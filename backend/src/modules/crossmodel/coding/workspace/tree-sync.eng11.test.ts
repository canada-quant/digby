/**
 * ENG-11 — the tar codec and the manifest sync (host ↔ remote checkout).
 * Pure Node + the local filesystem; the remote side is a second directory
 * driven with the same GNU tar / find commands a target runs.
 */

import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { readTar, writeTar } from './tar';
import {
  applyDown, commitUp, listingCommand, parseListing, planDown, planUp, pullListBytes, safeRelPath,
  syncLimits, syncNote, TreeSyncState, walkHostTree,
} from './tree-sync';

let host: string;
let remote: string;
beforeEach(async () => {
  host = await fs.mkdtemp(path.join(os.tmpdir(), 'eng11-host-'));
  remote = await fs.mkdtemp(path.join(os.tmpdir(), 'eng11-remote-'));
});
afterEach(async () => {
  await fs.rm(host, { recursive: true, force: true });
  await fs.rm(remote, { recursive: true, force: true });
});

const sh = (cmd: string, input?: Buffer) => execFileSync('bash', ['-c', cmd], { cwd: remote, input, maxBuffer: 64 * 1024 * 1024 });

describe('tar codec', () => {
  it('round-trips files, long pax names, symlinks and modes; GNU tar reads it', async () => {
    const long = `${'deep/'.repeat(30)}file-with-a-very-long-name-${'x'.repeat(80)}.txt`;
    const buf = writeTar([
      { name: 'a.txt', type: 'file', data: Buffer.from('hello\n'), mode: 0o644, mtimeSec: 1_700_000_000 },
      { name: 'bin/run.sh', type: 'file', data: Buffer.from('#!/bin/sh\necho hi\n'), mode: 0o755, mtimeSec: 1_700_000_001 },
      { name: long, type: 'file', data: Buffer.from('long'), mode: 0o600, mtimeSec: 1_700_000_002 },
      { name: 'link', type: 'symlink', linkTarget: 'a.txt', mtimeSec: 1_700_000_003 },
    ]);
    expect(buf.length % 10240).toBe(0);
    const back = readTar(buf);
    expect(back.map((e) => e.name)).toEqual(['a.txt', 'bin/run.sh', long, 'link']);
    expect(back[0].data.toString()).toBe('hello\n');
    expect(back[1].mode & 0o777).toBe(0o755);
    expect(back[3]).toMatchObject({ type: 'symlink', linkTarget: 'a.txt' });
    // GNU tar extracts it with the mtimes intact (the sync relies on that)
    sh('tar -xf -', buf);
    expect(await fs.readFile(path.join(remote, long), 'utf8')).toBe('long');
    expect((await fs.stat(path.join(remote, 'a.txt'))).mtimeMs).toBe(1_700_000_000_000);
    expect(await fs.readlink(path.join(remote, 'link'))).toBe('a.txt');
  });

  it('reads GNU tar output (GNU long names)', async () => {
    const name = `${'n'.repeat(150)}/f.txt`;
    await fs.mkdir(path.join(remote, 'n'.repeat(150)));
    await fs.writeFile(path.join(remote, name), 'gnu');
    const out = sh(`tar --format=gnu -cf - ${JSON.stringify(name)}`);
    expect(readTar(out).map((e) => [e.name, e.data.toString()])).toEqual([[name, 'gnu']]);
  });
});

describe('safeRelPath', () => {
  it.each([
    ['src/a.ts', 'src/a.ts'], ['./x', 'x'], ['/etc/passwd', null], ['../up', null], ['a/../b', null],
    ['node_modules/x', null], ['a/.git/config', null], ['line\nbreak', null], ['back\\slash', null], ['', null],
  ])('%j → %j', (input, want) => expect(safeRelPath(input)).toBe(want));
});

/** One sync round against the local "remote" dir: extract the up tar, run `cmd`, list, pull. */
async function round(state: TreeSyncState, cmd = 'true') {
  const limits = syncLimits(1, 64);
  const up = await planUp(host, state, limits);
  if (up.tar) sh('tar -xf - && { [ -s .digby-sync/delete ] && xargs -0 rm -f -- < .digby-sync/delete; rm -f .digby-sync/delete; true; }', up.tar);
  sh(cmd);
  commitUp(state, up);
  const listing = parseListing(sh(`${listingCommand()}`));
  const plan = planDown(state, listing, limits);
  let tarBuf: Buffer | null = null;
  if (plan.pull.length) {
    await fs.mkdir(path.join(remote, '.digby-sync'), { recursive: true });
    await fs.writeFile(path.join(remote, '.digby-sync', 'pull.list'), pullListBytes(plan.pull));
    tarBuf = sh('tar --null --no-unquote --no-recursion -cf - -T .digby-sync/pull.list');
  }
  const down = await applyDown(host, state, plan, tarBuf, listing);
  return { up, down };
}

describe('manifest sync', () => {
  it('pushes the host tree, pulls command output, carries deletions both ways', async () => {
    await fs.mkdir(path.join(host, 'src'));
    await fs.writeFile(path.join(host, 'src/a.ts'), 'export const a = 1;\n');
    await fs.writeFile(path.join(host, 'gone.txt'), 'bye');
    await fs.mkdir(path.join(host, 'node_modules/pkg'), { recursive: true });
    await fs.writeFile(path.join(host, 'node_modules/pkg/index.js'), 'never synced');
    const state = new TreeSyncState();

    const r1 = await round(state, 'mkdir -p dist && echo built > dist/out.js && rm -f gone.txt && mkdir -p node_modules/x && echo remote-only > node_modules/x/i.js');
    expect(r1.up.cold).toBe(true);
    expect(await fs.readFile(path.join(remote, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    await expect(fs.access(path.join(remote, 'node_modules/pkg'))).rejects.toThrow();
    expect(await fs.readFile(path.join(host, 'dist/out.js'), 'utf8')).toBe('built\n');
    expect(r1.down.deleted).toEqual(['gone.txt']);
    await expect(fs.access(path.join(host, 'gone.txt'))).rejects.toThrow();
    await expect(fs.access(path.join(host, 'node_modules/x'))).rejects.toThrow();

    // a same-size, same-second host edit is still detected (exact host mtime)
    await fs.writeFile(path.join(host, 'src/a.ts'), 'export const a = 2;\n');
    await fs.rm(path.join(host, 'dist/out.js'));
    const r2 = await round(state);
    expect([...r2.up.pushed.keys()]).toEqual(['src/a.ts']);
    expect(r2.up.deleted).toEqual(['dist/out.js']);
    expect(await fs.readFile(path.join(remote, 'src/a.ts'), 'utf8')).toBe('export const a = 2;\n');
    await expect(fs.access(path.join(remote, 'dist/out.js'))).rejects.toThrow();

    // nothing changed: no tar, nothing pulled
    const r3 = await round(state);
    expect(r3.up.tar).toBeNull();
    expect(r3.down.pulled).toEqual([]);
  });

  it('a file changed on BOTH sides keeps the host copy and says so; big remote files stay remote', async () => {
    await fs.writeFile(path.join(host, 'f.txt'), 'v1');
    const state = new TreeSyncState();
    await round(state);
    const limits = syncLimits(1, 64);
    const up = await planUp(host, state, limits);
    expect(up.tar).toBeNull();
    sh('echo remote-edit > f.txt && head -c 2000000 /dev/zero > big.bin');
    await fs.writeFile(path.join(host, 'f.txt'), 'host-edit-during-command');
    const listing = parseListing(sh(listingCommand()));
    const plan = planDown(state, listing, limits);
    expect(plan.tooLarge.map((t) => t.path)).toEqual(['big.bin']);
    await fs.mkdir(path.join(remote, '.digby-sync'), { recursive: true });
    await fs.writeFile(path.join(remote, '.digby-sync', 'pull.list'), pullListBytes(plan.pull));
    const down = await applyDown(host, state, plan, sh('tar --null --no-unquote --no-recursion -cf - -T .digby-sync/pull.list'), listing);
    expect(down.conflicts).toEqual(['f.txt']);
    expect(await fs.readFile(path.join(host, 'f.txt'), 'utf8')).toBe('host-edit-during-command');
    const note = syncNote(up, down, { maxFileMb: 1 });
    expect(note).toContain('left on the target (over 1 MB): big.bin');
    expect(note).toContain('changed on BOTH sides during the command — the host copy was kept: f.txt');
  });

  it('a hostile pull can never write outside the worktree (symlinked dir, absolute and .. names)', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'eng11-outside-'));
    try {
      await fs.symlink(outside, path.join(host, 'escape'));
      const state = new TreeSyncState();
      state.base = new Map();
      const evil = writeTar([
        { name: 'escape/pwned.txt', type: 'file', data: Buffer.from('x') },
        { name: '/etc/digby-pwned', type: 'file', data: Buffer.from('x') },
        { name: '../pwned', type: 'file', data: Buffer.from('x') },
        { name: 'ok.txt', type: 'file', data: Buffer.from('fine') },
      ]);
      const listing = new Map([['escape/pwned.txt', { size: 1, mtime: '1.0' }], ['ok.txt', { size: 4, mtime: '1.0' }]]);
      const down = await applyDown(host, state, { pull: ['escape/pwned.txt', 'ok.txt', '/etc/digby-pwned', '../pwned'], remoteDeleted: [], tooLarge: [] }, evil, listing);
      expect(await fs.readdir(outside)).toEqual([]);
      expect(down.pulled).toEqual(['ok.txt']);
      expect(down.conflicts).toEqual(['escape/pwned.txt']);
      expect((await walkHostTree(host)).get('escape')).toMatchObject({ kind: 'l' });
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});
