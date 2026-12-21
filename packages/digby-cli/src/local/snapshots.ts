/**
 * Local turn snapshots (`/rewind`), inline `/diff`, and `@file` tab-completion
 * for `digby code --local` (SOTA Phase 3A).
 *
 * Uses git plumbing (`git write-tree` / `git checkout` / `git status`) when
 * inside a git repository — capturing BOTH tracked changes and untracked file
 * snapshots cleanly without touching the user's stash stack or git history!
 * Falls back to lightweight bounded file-content snapshots for non-git folders.
 */

import { execFile } from 'node:child_process';
import { promises as fsp, existsSync, readdirSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Confinement } from './confine';

export interface TurnSnapshot {
  turn: number;
  label: string;
  createdAt: string;
  /** Git tree SHA captured via temporary GIT_INDEX_FILE when inside a git repo (zero full-tree RAM copy). */
  gitTreeSha?: string;
  /** Regular non-symlink tracked/untracked files inside `gitTreeSha` (mode 100644/100755 only; excludes 120000 symlinks & 160000 gitlinks). */
  gitRegularFiles?: Set<string>;
  /** File path -> Buffer (null means file did not exist at snapshot time; used for non-git dirs). */
  files: Map<string, Buffer | null>;
  /** Snapshot of all relative file paths present at capture time (including gitignored files so /rewind never deletes them). */
  presentFiles: Set<string>;
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.venv', '__pycache__', 'target']);
const MAX_SNAPSHOT_FILES = 1_500;
const MAX_SNAPSHOT_FILE_BYTES = 512 * 1024;
const MAX_SNAPSHOTS_KEPT = 25;

function execGit(
  cwd: string,
  args: string[],
  envExtra?: Record<string, string>,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: 10_000,
        maxBuffer: 4 * 1024 * 1024,
        ...(envExtra ? { env: { ...process.env, ...envExtra } } : {}),
      },
      (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

function execGitBuffer(
  cwd: string,
  args: string[],
): Promise<{ ok: boolean; stdout: Buffer }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, encoding: 'buffer' as any },
      (err, stdout) => {
        resolve({ ok: !err, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? '')) });
      },
    );
  });
}

/** Walk a workspace directory cleanly (bounded, skipping .git / node_modules). */
export function listWorkspaceFiles(root: string, maxFiles = MAX_SNAPSHOT_FILES): string[] {
  const out: string[] = [];
  const walk = (dir: string, relPrefix: string) => {
    if (out.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (out.length >= maxFiles) return;
      if (SKIP_DIRS.has(ent.name)) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(path.join(dir, ent.name), rel);
      } else if (ent.isFile()) {
        out.push(rel);
      }
    }
  };
  walk(root, '');
  return out;
}

/** Readline `@file` tab-completer over workspace files + slash commands. */
export function createReplCompleter(root: string | null): (line: string) => [string[], string] {
  const SLASH_COMMANDS = ['/help', '/session', '/status', '/mode', '/hooks', '/diff', '/rewind', '/sandbox', '/exit', '/quit'];
  let cachedFiles: string[] = [];
  let cachedAt = 0;

  const getFiles = (): string[] => {
    if (!root) return [];
    const now = Date.now();
    if (now - cachedAt > 5_000) {
      cachedFiles = listWorkspaceFiles(root, 1_000);
      cachedAt = now;
    }
    return cachedFiles;
  };

  return (line: string): [string[], string] => {
    if (line.startsWith('/')) {
      const hits = SLASH_COMMANDS.filter((c) => c.startsWith(line));
      return [hits.length ? hits : SLASH_COMMANDS, line];
    }
    const atMatch = /(?:^|\s)(@[^\s]*)$/.exec(line);
    if (atMatch && root) {
      const token = atMatch[1];
      const prefix = token.slice(1).toLowerCase();
      const files = getFiles();
      const hits = files
        .filter((f) => f.toLowerCase().startsWith(prefix) || f.toLowerCase().includes(prefix))
        .slice(0, 30)
        .map((f) => `@${f}`);
      return [hits, token];
    }
    return [[], line];
  };
}

/**
 * Per-session local turn snapshot store for instant `/rewind` & `/diff`.
 * Works on both git and non-git directories without mutating git history.
 */
export class TurnSnapshotStore {
  private readonly snapshots: TurnSnapshot[] = [];

  constructor(private readonly root: string) {}

  get count(): number {
    return this.snapshots.length;
  }

  list(): Array<{ turn: number; label: string; createdAt: string; files: number }> {
    return this.snapshots.map((s) => ({
      turn: s.turn,
      label: s.label,
      createdAt: s.createdAt,
      files: s.presentFiles.size,
    }));
  }

  /** Capture a pre-turn snapshot of the working tree. Uses `git write-tree` on a temp index in git repos (O(changed), zero RAM bloat). */
  async capture(label: string): Promise<TurnSnapshot> {
    // Prefer git object-store snapshot via an isolated temporary GIT_INDEX_FILE (never mutates user's .git/index or stash).
    const isGit = await execGit(this.root, ['rev-parse', '--is-inside-work-tree']);
    if (isGit.ok && isGit.stdout.trim() === 'true') {
      const tmpIndex = path.join(os.tmpdir(), `digby-snap-idx-${randomUUID()}`);
      try {
        const added = await execGit(this.root, ['add', '-A'], { GIT_INDEX_FILE: tmpIndex });
        const treeRes = added.ok ? await execGit(this.root, ['write-tree'], { GIT_INDEX_FILE: tmpIndex }) : { ok: false, stdout: '', stderr: '' };
        const treeSha = treeRes.ok ? treeRes.stdout.trim() : '';
        if (/^[0-9a-f]{40,64}$/i.test(treeSha)) {
          const ls = await execGit(this.root, ['ls-tree', '-r', '-z', treeSha]);
          const presentFiles = new Set<string>(listWorkspaceFiles(this.root, MAX_SNAPSHOT_FILES));
          const gitRegularFiles = new Set<string>();
          if (ls.ok) {
            for (const entry of ls.stdout.split('\0')) {
              if (!entry) continue;
              const tab = entry.indexOf('\t');
              if (tab < 0) continue;
              const mode = entry.slice(0, entry.indexOf(' '));
              const rel = entry.slice(tab + 1);
              if (!rel) continue;
              presentFiles.add(rel);
              // Only restore regular files (100644/100755) — never overwrite an in-repo symlink's target (mode 120000) or gitlink (160000).
              if (mode === '100644' || mode === '100755') {
                gitRegularFiles.add(rel);
              }
            }
          }
          const snap: TurnSnapshot = {
            turn: this.snapshots.length + 1,
            label: label.slice(0, 120),
            createdAt: new Date().toISOString(),
            gitTreeSha: treeSha,
            gitRegularFiles,
            files: new Map(),
            presentFiles,
          };
          this.snapshots.push(snap);
          if (this.snapshots.length > MAX_SNAPSHOTS_KEPT) this.snapshots.shift();
          return snap;
        }
      } finally {
        await fsp.unlink(tmpIndex).catch(() => undefined);
      }
    }

    const relFiles = listWorkspaceFiles(this.root, MAX_SNAPSHOT_FILES);
    const files = new Map<string, Buffer | null>();
    const presentFiles = new Set<string>(relFiles);

    for (const rel of relFiles) {
      const abs = path.join(this.root, rel);
      try {
        const st = await fsp.stat(abs);
        if (st.isFile() && st.size <= MAX_SNAPSHOT_FILE_BYTES) {
          files.set(rel, await fsp.readFile(abs));
        }
      } catch { /* skip unreadable file */ }
    }

    const snap: TurnSnapshot = {
      turn: this.snapshots.length + 1,
      label: label.slice(0, 120),
      createdAt: new Date().toISOString(),
      files,
      presentFiles,
    };
    this.snapshots.push(snap);
    if (this.snapshots.length > MAX_SNAPSHOTS_KEPT) this.snapshots.shift();
    return snap;
  }

  /**
   * Rewind the working tree to snapshot `turnNumber` (defaults to the most
   * recent captured snapshot). Restores modified/deleted files and removes
   * files created after that snapshot.
   */
  async rewind(turnNumber?: number): Promise<{
    ok: boolean;
    turn?: number;
    restored: string[];
    removed: string[];
    refused: string[];
    message: string;
  }> {
    if (!this.snapshots.length) {
      return { ok: false, restored: [], removed: [], refused: [], message: 'No local snapshots captured yet.' };
    }
    const target = turnNumber !== undefined
      ? this.snapshots.find((s) => s.turn === turnNumber)
      : this.snapshots[this.snapshots.length - 1];
    if (!target) {
      const available = this.snapshots.map((s) => `#${s.turn}`).join(', ');
      return { ok: false, restored: [], removed: [], refused: [], message: `Snapshot #${turnNumber} not found. Available: ${available}` };
    }

    // Every restore target is re-resolved through the same checkout confinement the
    // executor's write op uses: a directory component swapped for a symlink that
    // points out of the workspace (e.g. `rm -rf x && ln -s ~/.ssh x`) is refused
    // instead of followed, so /rewind can never write outside the workspace root.
    let confine: Confinement;
    try {
      confine = await Confinement.create(this.root);
    } catch (err: any) {
      return { ok: false, restored: [], removed: [], refused: [], message: `Cannot rewind — workspace root is unavailable: ${String(err?.message ?? err)}` };
    }

    const restored: string[] = [];
    const removed: string[] = [];
    const refused: string[] = [];

    // 1. Remove files created after the snapshot (confined so a TOCTOU symlink swap
    //    can never unlink files outside the workspace root).
    const currentFiles = listWorkspaceFiles(this.root, MAX_SNAPSHOT_FILES);
    for (const rel of currentFiles) {
      if (!target.presentFiles.has(rel)) {
        let abs: string;
        try {
          abs = await confine.resolve(rel, 'write');
        } catch {
          refused.push(rel);
          continue;
        }
        try {
          await fsp.unlink(abs);
          removed.push(rel);
        } catch { /* best-effort */ }
      }
    }

    // 2. Restore any file whose content changed or was deleted
    if (target.gitTreeSha) {
      const restoreSet = target.gitRegularFiles ?? target.presentFiles;
      for (const rel of restoreSet) {
        let abs: string;
        try {
          abs = await confine.resolve(rel, 'write');
        } catch {
          refused.push(rel);
          continue;
        }
        // Refuse if the path on disk is a symlink (prevents writing over an in-repo symlink target).
        try {
          const lst = await fsp.lstat(path.join(this.root, rel));
          if (lst.isSymbolicLink()) {
            refused.push(rel);
            continue;
          }
        } catch { /* file does not exist yet — safe to recreate */ }
        const blob = await execGitBuffer(this.root, ['show', `${target.gitTreeSha}:${rel}`]);
        if (!blob.ok) continue;
        let same = false;
        try {
          if (existsSync(abs)) {
            const cur = await fsp.readFile(abs);
            same = cur.equals(blob.stdout);
          }
        } catch { same = false; }
        if (!same) {
          await fsp.mkdir(path.dirname(abs), { recursive: true });
          await fsp.writeFile(abs, blob.stdout);
          restored.push(rel);
        }
      }
    } else {
      for (const [rel, buf] of target.files) {
        if (buf === null) continue;
        let abs: string;
        try {
          abs = await confine.resolve(rel, 'write');
        } catch {
          // A symlink component points out of the workspace (symlink_escape) or
          // into .git (protected) — refuse the restore rather than follow it.
          refused.push(rel);
          continue;
        }
        let same = false;
        try {
          if (existsSync(abs)) {
            const cur = await fsp.readFile(abs);
            same = cur.equals(buf);
          }
        } catch { same = false; }
        if (!same) {
          await fsp.mkdir(path.dirname(abs), { recursive: true });
          await fsp.writeFile(abs, buf);
          restored.push(rel);
        }
      }
    }

    return {
      ok: true,
      turn: target.turn,
      restored,
      removed,
      refused,
      message: `Rewound to snapshot #${target.turn} (${target.label || 'pre-turn'}): restored ${restored.length} file(s), removed ${removed.length} new file(s)${refused.length ? `, refused ${refused.length} path(s) that now resolve outside the workspace (${refused.join(', ')})` : ''}.`,
    };
  }

  /** Return a unified git diff (or summary of changed files vs last snapshot for non-git dirs). */
  async diff(): Promise<string> {
    const g = await execGit(this.root, ['diff', '--stat', '--patch']);
    if (g.ok) {
      const untracked = await execGit(this.root, ['ls-files', '--others', '--exclude-standard']);
      const parts: string[] = [];
      if (g.stdout.trim()) parts.push(g.stdout.trim());
      if (untracked.ok && untracked.stdout.trim()) {
        parts.push(`Untracked files:\n${untracked.stdout.trim().split('\n').map((f) => `  + ${f}`).join('\n')}`);
      }
      return parts.length ? parts.join('\n\n') : '(working tree clean — no changes)';
    }

    const latest = this.snapshots[this.snapshots.length - 1];
    if (!latest) return '(not a git repo and no snapshots captured yet)';
    const currentFiles = new Set(listWorkspaceFiles(this.root, MAX_SNAPSHOT_FILES));
    const lines: string[] = [];
    for (const f of currentFiles) {
      if (!latest.presentFiles.has(f)) lines.push(`+ ${f} (added)`);
      else {
        const snapBuf = latest.files.get(f);
        if (snapBuf) {
          try {
            const cur = await fsp.readFile(path.join(this.root, f));
            if (!cur.equals(snapBuf)) lines.push(`M ${f} (modified)`);
          } catch { /* skip */ }
        }
      }
    }
    for (const f of latest.presentFiles) {
      if (!currentFiles.has(f)) lines.push(`- ${f} (deleted)`);
    }
    return lines.length ? lines.join('\n') : '(no changes since last snapshot)';
  }
}
