/**
 * ENG-11 — syncing the host worktree with a remote checkout (ssh, kubernetes,
 * remote runner). The host copy stays authoritative (types.ts); before a
 * command the files that changed on the host since the last sync go UP in one
 * tar stream (plus the paths deleted on the host), and after the command the
 * files the command changed come DOWN.
 *
 * WHY NOT git push/pull OR rsync (the two obvious choices):
 *   - git push/pull moves COMMITS; the agent's working state is mostly
 *     uncommitted (edits between commits, untracked files, git-ignored env
 *     files such as $DIGBY_ENV). Shipping it would mean a WIP commit around
 *     every command, racing the checkpoint/commit machinery and polluting
 *     history.
 *   - rsync is one-directional per run, and its --delete cannot tell "deleted
 *     on the target" from "created on the host since the last sync" — a
 *     two-way sync with it loses files. It is also absent from the backend
 *     image.
 *   This sync keeps a per-session MANIFEST of what both sides agreed on at the
 *   last sync (size + host mtime + remote mtime per file), so it knows which
 *   side changed a file, carries deletions both ways, detects conflicts (the
 *   host wins and the result says so), and needs only bash + GNU tar + GNU find
 *   on the target. It rides the target's own exec channel (ssh stdin, the
 *   pods/exec websocket, the runner's exec call): a command with no remote
 *   changes costs ONE round trip; one that changed files costs two.
 *
 * Git: the target checkout is a real git repository initialised from a bundle
 * of the host HEAD (history intact, so `git log` / `git grep` / glob work) and
 * moved along when the host HEAD moves. Commits are made on the host
 * (git_commit); a commit made on the target is folded back (soft reset) so its
 * content arrives as uncommitted changes.
 *
 * Not synced: reinstallable directories (node_modules, .venv, __pycache__,
 * .next, …) — they are built on the target for the target's platform — files
 * over the size cap, names containing a newline or a backslash, and (down) any
 * symlink. Every host write is confined to the worktree without following a
 * symlink (a hostile target cannot write outside it).
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { readTar, writeTar, type TarEntryIn } from './tar';
import { shq } from './shell-quote';

const execFileAsync = promisify(execFile);

/** Directory / file names never synced in either direction (anywhere in the tree). */
export const SYNC_EXCLUDED_NAMES: readonly string[] = [
  '.git', 'node_modules', '.venv', 'venv', '__pycache__', '.next', '.turbo', '.pnpm-store',
  '.mypy_cache', '.pytest_cache', '.tox', '.gradle', '.digby-sync',
];
export const DEFAULT_SYNC_MAX_FILE_MB = 100;
export const DEFAULT_SYNC_MAX_TOTAL_MB = 1024;

export interface SyncLimits { maxFileBytes: number; maxTotalBytes: number }
export function syncLimits(maxFileMb?: number | null, maxTotalMb?: number | null): SyncLimits {
  const f = Number.isFinite(maxFileMb as number) && (maxFileMb as number) > 0 ? (maxFileMb as number) : DEFAULT_SYNC_MAX_FILE_MB;
  const t = Number.isFinite(maxTotalMb as number) && (maxTotalMb as number) > 0 ? (maxTotalMb as number) : DEFAULT_SYNC_MAX_TOTAL_MB;
  return { maxFileBytes: Math.floor(f * 1024 * 1024), maxTotalBytes: Math.floor(t * 1024 * 1024) };
}

export interface ManifestEntry {
  kind: 'f' | 'l';
  size: number;
  /** Host mtime (ms, exact) at the last sync. */
  hostMtimeMs: number;
  /** The target's `%T@` mtime text at the last sync; null = pushed, not yet listed (expected: whole seconds of hostMtimeMs). */
  remoteMtime: string | null;
  link?: string;
}

export interface HostNode { kind: 'f' | 'l'; size: number; mtimeMs: number; mode: number; link?: string }

/** Per (session, target) sync state — in memory; a process restart starts cold (union, nothing deleted). */
export class TreeSyncState {
  base: Map<string, ManifestEntry> | null = null;
  /** The host HEAD the target's git was last moved to; null = never. */
  remoteHead: string | null = null;
  /** 'history' = initialised from a bundle; 'plain' = a bare `git init` (the bundle could not be made / fetched). */
  gitMode: 'history' | 'plain' | 'unknown' = 'unknown';
  private chain: Promise<unknown> = Promise.resolve();
  /** Serialize sync steps for one checkout (parallel workers share it). */
  locked<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }
}

const states = new Map<string, TreeSyncState>();
export function treeSyncState(key: string): TreeSyncState {
  let s = states.get(key);
  if (!s) { s = new TreeSyncState(); states.set(key, s); }
  return s;
}
export function forgetTreeSyncState(key: string): void { states.delete(key); }

/** A relative path safe to sync, or null (absolute, '..', excluded segment, newline / backslash / NUL). Pure. */
export function safeRelPath(name: string): string | null {
  const n = String(name || '').replace(/^\.\//, '');
  if (!n || n.startsWith('/') || /[\n\r\\\0]/.test(n)) return null;
  const segs = n.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return null;
  if (segs.some((s) => SYNC_EXCLUDED_NAMES.includes(s))) return null;
  return n;
}

/** Walk the host worktree (lstat — never follows a symlink). */
export async function walkHostTree(root: string): Promise<Map<string, HostNode>> {
  const out = new Map<string, HostNode>();
  async function walk(dirAbs: string, rel: string): Promise<void> {
    let entries: import('fs').Dirent[];
    try { entries = await fs.readdir(dirAbs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (SYNC_EXCLUDED_NAMES.includes(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (!safeRelPath(r)) continue;
      const abs = path.join(dirAbs, e.name);
      let st: import('fs').Stats;
      try { st = await fs.lstat(abs); } catch { continue; }
      if (st.isDirectory()) await walk(abs, r);
      else if (st.isFile()) out.set(r, { kind: 'f', size: st.size, mtimeMs: st.mtimeMs, mode: st.mode & 0o777 });
      else if (st.isSymbolicLink()) {
        const link = await fs.readlink(abs).catch(() => null);
        if (link !== null) out.set(r, { kind: 'l', size: 0, mtimeMs: st.mtimeMs, mode: 0o777, link });
      }
    }
  }
  await walk(root, '');
  return out;
}

export interface UpPlan {
  /** The tar to extract in the remote checkout (null = nothing to send). */
  tar: Buffer | null;
  pushed: Map<string, HostNode>;
  deleted: string[];
  skippedLarge: string[];
  /** The host tree this plan was computed from (the base after a successful run). */
  host: Map<string, HostNode>;
  cold: boolean;
}

export const DELETE_LIST_PATH = '.digby-sync/delete';

function hostChanged(node: HostNode, base: ManifestEntry | undefined): boolean {
  if (!base) return true;
  if (base.kind !== node.kind) return true;
  if (node.kind === 'l') return base.link !== node.link;
  return base.size !== node.size || base.hostMtimeMs !== node.mtimeMs;
}

export async function planUp(root: string, state: TreeSyncState, limits: SyncLimits): Promise<UpPlan> {
  const host = await walkHostTree(root);
  const base = state.base;
  const cold = base === null;
  const pushed = new Map<string, HostNode>();
  const skippedLarge: string[] = [];
  const entries: TarEntryIn[] = [];
  let total = 0;
  for (const [rel, node] of host) {
    if (!hostChanged(node, base?.get(rel))) continue;
    if (node.kind === 'l') {
      entries.push({ name: rel, type: 'symlink', linkTarget: node.link, mtimeSec: Math.floor(node.mtimeMs / 1000) });
      pushed.set(rel, node);
      continue;
    }
    if (node.size > limits.maxFileBytes) { skippedLarge.push(rel); continue; }
    if (total + node.size > limits.maxTotalBytes) {
      throw new Error(`the worktree changes to sync exceed the ${Math.round(limits.maxTotalBytes / 1048576)} MB per-sync cap — commit or remove large files, or raise the target's sync limit`);
    }
    let data: Buffer;
    try { data = await fs.readFile(path.join(root, rel)); } catch { continue; }
    total += data.length;
    entries.push({ name: rel, type: 'file', data, mode: node.mode, mtimeSec: Math.floor(node.mtimeMs / 1000) });
    pushed.set(rel, { ...node, size: data.length });
  }
  const deleted: string[] = [];
  if (base) for (const [rel] of base) if (!host.has(rel)) deleted.push(rel);
  if (deleted.length) {
    entries.push({ name: DELETE_LIST_PATH, type: 'file', data: Buffer.from(deleted.map((d) => `./${d}`).join('\0') + '\0'), mode: 0o600 });
  }
  return { tar: entries.length ? writeTar(entries) : null, pushed, deleted, skippedLarge, host, cold };
}

/** After the remote extracted an UpPlan: the manifest records what both sides now hold. */
export function commitUp(state: TreeSyncState, plan: UpPlan): void {
  const base = state.base ?? new Map<string, ManifestEntry>();
  for (const rel of plan.deleted) base.delete(rel);
  for (const [rel, node] of plan.pushed) {
    base.set(rel, { kind: node.kind, size: node.size, hostMtimeMs: node.mtimeMs, remoteMtime: null, ...(node.link !== undefined ? { link: node.link } : {}) });
  }
  state.base = base;
}

export interface Listed { size: number; mtime: string }

/** Parse the target's `find … -printf '%s %T@ %P\0'` listing. Pure. */
export function parseListing(buf: Buffer | string): Map<string, Listed> {
  const out = new Map<string, Listed>();
  const text = typeof buf === 'string' ? buf : buf.toString('utf8');
  for (const rec of text.split('\0')) {
    if (!rec) continue;
    const a = rec.indexOf(' ');
    const b = a >= 0 ? rec.indexOf(' ', a + 1) : -1;
    if (a < 0 || b < 0) continue;
    const size = Number(rec.slice(0, a));
    const mtime = rec.slice(a + 1, b);
    const rel = safeRelPath(rec.slice(b + 1));
    if (!rel || !Number.isFinite(size)) continue;
    out.set(rel, { size, mtime });
  }
  return out;
}

/** The target-side listing command (run in the checkout root). Pure, constant. */
export function listingCommand(): string {
  const prune = SYNC_EXCLUDED_NAMES.map((n) => `-name ${shq(n)}`).join(' -o ');
  return `find . \\( ${prune} \\) -prune -o -type f -printf '%s %T@ %P\\0'`;
}

export interface DownPlan {
  pull: string[];
  remoteDeleted: string[];
  tooLarge: Array<{ path: string; size: number }>;
}

function sameSecond(remoteMtime: string, hostMtimeMs: number): boolean {
  const r = Number(remoteMtime);
  return Number.isFinite(r) && Math.floor(r) === Math.floor(hostMtimeMs / 1000);
}

/** Which files the command changed / created / deleted on the target. Records unchanged remote mtimes. */
export function planDown(state: TreeSyncState, listing: Map<string, Listed>, limits: SyncLimits): DownPlan {
  const base = state.base ?? new Map<string, ManifestEntry>();
  state.base = base;
  const pull: string[] = [];
  const tooLarge: DownPlan['tooLarge'] = [];
  for (const [rel, l] of listing) {
    const b = base.get(rel);
    if (b && b.kind === 'f' && b.size === l.size) {
      if (b.remoteMtime === l.mtime) continue;
      if (b.remoteMtime === null && sameSecond(l.mtime, b.hostMtimeMs)) { b.remoteMtime = l.mtime; continue; }
    }
    if (l.size > limits.maxFileBytes) { tooLarge.push({ path: rel, size: l.size }); continue; }
    pull.push(rel);
  }
  const remoteDeleted: string[] = [];
  for (const [rel, b] of base) if (b.kind === 'f' && !listing.has(rel)) remoteDeleted.push(rel);
  return { pull, remoteDeleted, tooLarge };
}

/** The NUL-separated pull list (`./`-prefixed: never read as a tar option). */
export function pullListBytes(paths: string[]): Buffer {
  return Buffer.from(paths.map((p) => `./${p}`).join('\0') + '\0', 'utf8');
}

/** Confine `rel` under `root` WITHOUT following a symlink: every existing ancestor must be a real directory. */
async function confinedTarget(root: string, rel: string): Promise<string | null> {
  const segs = rel.split('/');
  let cur = root;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = path.join(cur, segs[i]);
    const st = await fs.lstat(cur).catch(() => null);
    if (!st) { await fs.mkdir(cur).catch(() => {}); const again = await fs.lstat(cur).catch(() => null); if (!again?.isDirectory()) return null; continue; }
    if (!st.isDirectory()) return null; // a symlink or a file in the way
  }
  const abs = path.join(root, rel);
  const st = await fs.lstat(abs).catch(() => null);
  if (st && !st.isFile()) return null; // never replace a symlink / dir with a file
  return abs;
}

export interface DownResult { pulled: string[]; deleted: string[]; conflicts: string[]; tooLarge: DownPlan['tooLarge'] }

/** Apply a pulled tar + the remote deletions to the host copy. The host wins a conflict. */
export async function applyDown(root: string, state: TreeSyncState, plan: DownPlan, tarBuf: Buffer | null, listing: Map<string, Listed>): Promise<DownResult> {
  const base = state.base ?? new Map<string, ManifestEntry>();
  state.base = base;
  const pulled: string[] = [];
  const deleted: string[] = [];
  const conflicts: string[] = [];
  const want = new Set(plan.pull);
  const hostNow = async (rel: string) => fs.lstat(path.join(root, rel)).catch(() => null);
  const hostChangedSinceBase = (st: import('fs').Stats | null, b: ManifestEntry | undefined) => {
    if (!st) return !!b; // host deleted it since the last sync
    if (!b) return true; // host created it during the command
    return !st.isFile() || st.size !== b.size || st.mtimeMs !== b.hostMtimeMs;
  };
  for (const e of tarBuf ? readTar(tarBuf) : []) {
    if (e.type !== 'file') continue;
    const rel = safeRelPath(e.name);
    if (!rel || !want.has(rel)) continue;
    const st = await hostNow(rel);
    const b = base.get(rel);
    if (st && hostChangedSinceBase(st, b)) { conflicts.push(rel); continue; }
    const abs = await confinedTarget(root, rel);
    if (!abs) { conflicts.push(rel); continue; }
    const tmp = path.join(path.dirname(abs), `.digby-sync-${crypto.randomBytes(6).toString('hex')}`);
    try {
      await fs.writeFile(tmp, e.data, { mode: (e.mode & 0o755) | 0o600 });
      await fs.rename(tmp, abs);
    } catch { await fs.rm(tmp, { force: true }).catch(() => {}); conflicts.push(rel); continue; }
    const after = await fs.lstat(abs).catch(() => null);
    const listed = listing.get(rel);
    if (after) base.set(rel, { kind: 'f', size: after.size, hostMtimeMs: after.mtimeMs, remoteMtime: listed?.mtime ?? null });
    pulled.push(rel);
  }
  for (const rel of plan.remoteDeleted) {
    const st = await hostNow(rel);
    const b = base.get(rel);
    if (st && hostChangedSinceBase(st, b)) { conflicts.push(rel); continue; }
    if (st && st.isFile()) await fs.rm(path.join(root, rel), { force: true }).catch(() => {});
    base.delete(rel);
    deleted.push(rel);
  }
  return { pulled, deleted, conflicts, tooLarge: plan.tooLarge };
}

/** One line for the command result when the sync did anything worth telling the agent. '' otherwise. */
export function syncNote(up: Pick<UpPlan, 'skippedLarge'> | null, down: DownResult | null, opts: { maxFileMb: number; folded?: boolean; gitPlain?: boolean }): string {
  const bits: string[] = [];
  if (up?.skippedLarge.length) bits.push(`not sent to the target (over ${opts.maxFileMb} MB): ${up.skippedLarge.slice(0, 8).join(', ')}${up.skippedLarge.length > 8 ? ` (+${up.skippedLarge.length - 8} more)` : ''}`);
  if (down?.tooLarge.length) bits.push(`left on the target (over ${opts.maxFileMb} MB): ${down.tooLarge.slice(0, 8).map((t) => `${t.path} (${Math.round(t.size / 1048576)} MB)`).join(', ')}${down.tooLarge.length > 8 ? ` (+${down.tooLarge.length - 8} more)` : ''}`);
  if (down?.conflicts.length) bits.push(`changed on BOTH sides during the command — the host copy was kept: ${down.conflicts.slice(0, 8).join(', ')}${down.conflicts.length > 8 ? ` (+${down.conflicts.length - 8} more)` : ''}`);
  if (opts.folded) bits.push('a commit made on the target was folded back into uncommitted changes — commit with git_commit (the host holds the history)');
  if (opts.gitPlain) bits.push('git history is not available on the target (a plain repository was initialised there)');
  return bits.length ? `[workspace sync: ${bits.join('; ')}]` : '';
}

// ── Git: the target's repository follows the host HEAD ───────────────────────

export async function hostHead(worktree: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: worktree, timeout: 15_000 });
    const sha = stdout.toString().trim();
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
  } catch { return null; }
}

/** A bundle moving the target from `from` to the host HEAD (incremental when `from` is an ancestor). null = cannot make one. */
export async function hostBundle(worktree: string, head: string, from: string | null): Promise<Buffer | null> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-bundle-'));
  const file = path.join(dir, 'b.bundle');
  try {
    let range = 'HEAD';
    if (from && from !== head) {
      const anc = await execFileAsync('git', ['merge-base', '--is-ancestor', from, head], { cwd: worktree, timeout: 15_000 }).then(() => true).catch(() => false);
      if (anc) range = `${from}..HEAD`;
    }
    await execFileAsync('git', ['bundle', 'create', file, range], { cwd: worktree, timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
    return await fs.readFile(file);
  } catch {
    return null;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * The target-side script fragment that moves its repository to `head` from a
 * bundle of `len` bytes on stdin (or, with len 0, just makes sure a repository
 * exists). Run in the checkout root. Pure.
 */
export function gitUpdateFragment(len: number, head: string | null): string {
  if (!len || !head) return '{ [ -d .git ] || git init -q 2>/dev/null; } ;';
  return `head -c ${len} > .digby-sync/in.bundle; { [ -d .git ] || git init -q; } 2>/dev/null; ` +
    `if git fetch -q .digby-sync/in.bundle HEAD 2>/dev/null && git reset -q FETCH_HEAD 2>/dev/null; then :; else echo __DIGBY_GIT_BUNDLE_FAILED__ >&2; fi; rm -f .digby-sync/in.bundle;`;
}

/** Fold a commit made on the target back onto the host HEAD (soft reset keeps the files). Pure. */
export function gitFoldFragment(expectedHead: string | null): string {
  if (!expectedHead || !/^[0-9a-f]{40,64}$/.test(expectedHead)) return '';
  return `if [ -d .git ] && git cat-file -e ${expectedHead}^{commit} 2>/dev/null && [ "$(git rev-parse -q --verify HEAD 2>/dev/null)" != "${expectedHead}" ]; then git reset -q --soft ${expectedHead} 2>/dev/null && __digby_folded=1; fi;`;
}
