/**
 * ENG-6 — REPOSITORY-scope skills: discovered from a coding session's worktree.
 *
 * Where: `.digby/skills/<folder>/SKILL.md`, and for compatibility
 * `.claude/skills/<folder>/SKILL.md`. On a name clash `.digby/skills` wins (and
 * the first folder alphabetically wins inside one root); the loser is reported
 * as a problem, never silently merged.
 *
 * UNTRUSTED CONTENT. These files come from the repository, not from the owner —
 * anyone who can commit to the repo can write one. So discovery is defensive:
 *   - nothing is ever followed through a SYMLINK: the `.digby` / `.claude` dir,
 *     the `skills` dir, a skill folder, SKILL.md and every component of a
 *     read_skill_file path must be real entries (lstat), and every resolved
 *     path must stay inside the worktree / the skill folder (realpath check);
 *   - bounded: ≤ 100 folders scanned per root, ≤ 100 skills, SKILL.md ≤ 64 KB,
 *     a skill file read ≤ 64 KB (longer is cut, binary is refused), a folder
 *     listing ≤ 50 entries, 3 levels deep;
 *   - read-only: nothing here writes, executes or interprets a file.
 * What the agent is told about this content (framing) lives in run-skills.ts.
 */

import { promises as fs, constants as fsConstants } from 'fs';
import path from 'path';
import { parseSkillMd, SKILL_LIMITS, SKILL_NAME_RE, type ParsedSkill } from './skill-md';

/**
 * Repository folders skills are read from, in precedence order.
 * `.digby/skills` always wins, followed by `.claude/skills`, the cross-harness
 * open standard `.agents/skills`, and other major AI coding harness skill roots.
 */
export const REPO_SKILL_ROOTS: readonly string[] = [
  '.digby/skills',
  '.claude/skills',
  '.agents/skills',
  '.gemini/skills',
  '.cursor/skills',
  '.codex/skills',
  '.opencode/skills',
  '.windsurf/skills',
  '.github/skills',
];

export const REPO_SKILL_LIMITS = Object.freeze({
  /** Folders looked at per root (alphabetical). */
  maxDirsPerRoot: 100,
  /** Repository skills kept in all. */
  maxSkills: 100,
  /** One read_skill_file read, in bytes (longer files are cut). */
  fileReadMaxBytes: 64 * 1024,
  /** Paths listed for a skill folder. */
  listMaxFiles: 50,
  /** Folder depth listed (1 = the skill folder itself). */
  listMaxDepth: 3,
  /** Characters in a read_skill_file path. */
  pathMax: 512,
});

export interface RepoSkill {
  name: string;
  description: string;
  whenToUse?: string;
  /** The root it was found under (e.g. '.digby/skills', '.claude/skills', '.agents/skills', '.gemini/skills'). */
  root: string;
  /** The skill's folder name under that root. */
  folder: string;
  /** The folder's real absolute path (inside the worktree), or '' when backed by clientWorkspace. */
  dir: string;
  /** Checkout-relative POSIX folder path when discovered over a clientWorkspace. */
  clientRelDir?: string;
  /** Front-matter keys present but ignored (e.g. allowed-tools). */
  ignoredKeys: string[];
}

/** Narrow read-only view of ClientWorkspace used for local-checkout repo skills. */
export interface ClientRepoSkillReader {
  listDir(p: string): Promise<Array<{ name: string; type: string }>>;
  readFile(p: string): Promise<{ content: string; bytes: number }>;
}

export interface RepoSkillProblem {
  /** Repo-relative path of the folder / file the problem is about. */
  path: string;
  reason: string;
}

export interface RepoSkillDiscovery {
  skills: RepoSkill[];
  problems: RepoSkillProblem[];
}

const isInside = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

async function lstatOrNull(p: string) {
  try { return await fs.lstat(p); } catch { return null; }
}

/** O_NOFOLLOW where the platform has it: the open itself refuses a final-component symlink (no lstat→open race). */
const OPEN_NOFOLLOW = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

/**
 * Open a REGULAR file without following a symlink and read at most `maxBytes`.
 * `expectIno` (from an earlier lstat) must match the opened inode — a swap
 * between the check and the open is refused. Never throws.
 */
export async function readNoFollow(file: string, maxBytes: number, expectIno?: number): Promise<{ ok: true; buf: Buffer; size: number } | { ok: false; error: string }> {
  let handle: import('fs/promises').FileHandle | null = null;
  try {
    handle = await fs.open(file, OPEN_NOFOLLOW);
    const st = await handle.stat();
    if (!st.isFile()) return { ok: false, error: 'not a regular file' };
    if (expectIno !== undefined && st.ino !== expectIno) return { ok: false, error: 'the file changed while it was being read — refused' };
    const want = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(want);
    const { bytesRead } = await handle.read(buf, 0, want, 0);
    return { ok: true, buf: buf.subarray(0, bytesRead), size: st.size };
  } catch (err: any) {
    if (err?.code === 'ELOOP') return { ok: false, error: 'a symlink — refused' };
    return { ok: false, error: `could not read it (${err?.code || err?.message || 'error'})` };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Read + parse one skill folder's SKILL.md, refusing a symlinked or oversized
 * file. `dir` must already be a real directory. Never throws.
 */
export async function readSkillMd(dir: string, fallbackName?: string): Promise<{ ok: true; skill: ParsedSkill } | { ok: false; error: string }> {
  const file = path.join(dir, 'SKILL.md');
  const st = await lstatOrNull(file);
  if (!st) return { ok: false, error: 'no SKILL.md in the folder' };
  if (st.isSymbolicLink()) return { ok: false, error: 'SKILL.md is a symlink — refused' };
  if (!st.isFile()) return { ok: false, error: 'SKILL.md is not a regular file' };
  if (st.size > SKILL_LIMITS.fileMaxBytes) {
    return { ok: false, error: `SKILL.md is ${st.size.toLocaleString('en-US')} bytes; the limit is ${SKILL_LIMITS.fileMaxBytes.toLocaleString('en-US')} (64 KB)` };
  }
  const read = await readNoFollow(file, SKILL_LIMITS.fileMaxBytes + 1, st.ino);
  if (!read.ok) return { ok: false, error: `SKILL.md: ${read.error}` };
  if (read.size > SKILL_LIMITS.fileMaxBytes) {
    return { ok: false, error: `SKILL.md is ${read.size.toLocaleString('en-US')} bytes; the limit is ${SKILL_LIMITS.fileMaxBytes.toLocaleString('en-US')} (64 KB)` };
  }
  return parseSkillMd(read.buf.toString('utf8'), { fallbackName: fallbackName && SKILL_NAME_RE.test(fallbackName) ? fallbackName : undefined });
}

/** The real path of `<worktree>/<root>` when every component is a real directory inside the worktree; else a reason. */
async function realRoot(realWorktree: string, root: string): Promise<{ dir: string } | { missing: true } | { reason: string }> {
  let cur = realWorktree;
  for (const seg of root.split('/')) {
    cur = path.join(cur, seg);
    const st = await lstatOrNull(cur);
    if (!st) return { missing: true };
    if (st.isSymbolicLink()) return { reason: `${path.relative(realWorktree, cur)} is a symlink — skills there are ignored` };
    if (!st.isDirectory()) return { missing: true };
  }
  try {
    const real = await fs.realpath(cur);
    if (!isInside(real, realWorktree)) return { reason: `${root} resolves outside the repository — ignored` };
    return { dir: real };
  } catch { return { missing: true }; }
}

/**
 * Discover the repository skills of a worktree (both roots, precedence
 * resolved). Never throws; a missing worktree or root is simply empty.
 */
export async function discoverRepoSkills(worktree: string | null | undefined): Promise<RepoSkillDiscovery> {
  const out: RepoSkillDiscovery = { skills: [], problems: [] };
  if (!worktree) return out;
  let realWorktree: string;
  try { realWorktree = await fs.realpath(worktree); } catch { return out; }
  const seen = new Map<string, RepoSkill>();
  for (const root of REPO_SKILL_ROOTS) {
    const r = await realRoot(realWorktree, root);
    if ('missing' in r) continue;
    if ('reason' in r) { out.problems.push({ path: root, reason: r.reason }); continue; }
    let entries: import('fs').Dirent[];
    try { entries = await fs.readdir(r.dir, { withFileTypes: true }); } catch { continue; }
    const folders = entries.filter((e) => !e.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name));
    if (folders.length > REPO_SKILL_LIMITS.maxDirsPerRoot) {
      out.problems.push({ path: root, reason: `${folders.length} entries — only the first ${REPO_SKILL_LIMITS.maxDirsPerRoot} are read` });
    }
    for (const e of folders.slice(0, REPO_SKILL_LIMITS.maxDirsPerRoot)) {
      const rel = `${root}/${e.name}`;
      if (e.isSymbolicLink()) { out.problems.push({ path: rel, reason: 'a symlink — refused' }); continue; }
      if (!e.isDirectory()) continue; // a stray file next to the skill folders
      const dir = path.join(r.dir, e.name);
      let realDir: string;
      try { realDir = await fs.realpath(dir); } catch { continue; }
      if (!isInside(realDir, realWorktree)) { out.problems.push({ path: rel, reason: 'resolves outside the repository — refused' }); continue; }
      const parsed = await readSkillMd(realDir, e.name);
      if (!parsed.ok) { out.problems.push({ path: `${rel}/SKILL.md`, reason: parsed.error }); continue; }
      const prior = seen.get(parsed.skill.name);
      if (prior) {
        out.problems.push({ path: `${rel}/SKILL.md`, reason: `skill "${parsed.skill.name}" is already defined in ${prior.root}/${prior.folder} — that one is used` });
        continue;
      }
      if (seen.size >= REPO_SKILL_LIMITS.maxSkills) {
        out.problems.push({ path: rel, reason: `more than ${REPO_SKILL_LIMITS.maxSkills} repository skills — the rest are ignored` });
        break;
      }
      const skill: RepoSkill = {
        name: parsed.skill.name, description: parsed.skill.description,
        ...(parsed.skill.whenToUse ? { whenToUse: parsed.skill.whenToUse } : {}),
        root, folder: e.name, dir: realDir, ignoredKeys: parsed.skill.ignoredKeys,
      };
      seen.set(skill.name, skill);
      out.skills.push(skill);
    }
  }
  return out;
}

/**
 * Validate a path the model asked for, relative to a skill folder: non-empty,
 * bounded, forward slashes, no absolute path, no NUL, no `..` segment. `./`
 * segments are dropped. Returns the clean segments or a reason. Pure.
 */
export function cleanSkillFilePath(raw: unknown): { ok: true; segments: string[] } | { ok: false; reason: string } {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, reason: 'give a "path" relative to the skill folder, e.g. "reference.md"' };
  const p = raw.trim();
  if (p.length > REPO_SKILL_LIMITS.pathMax) return { ok: false, reason: `path is longer than ${REPO_SKILL_LIMITS.pathMax} characters` };
  if (p.includes('\u0000')) return { ok: false, reason: 'path contains a NUL character' };
  if (p.includes('\\')) return { ok: false, reason: 'use forward slashes in the path' };
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.startsWith('~')) return { ok: false, reason: 'the path must be relative to the skill folder' };
  const segments = p.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.some((s) => s === '..')) return { ok: false, reason: '".." is not allowed — only files inside the skill folder can be read' };
  if (!segments.length) return { ok: false, reason: 'give a file path, not the folder itself' };
  return { ok: true, segments };
}

export type SkillFileRead =
  | { ok: true; path: string; content: string; bytes: number; truncated: boolean }
  | { ok: false; reason: string };

/**
 * Read one file inside a repository skill folder: every path component must be
 * a real (non-symlink) entry, the file a regular file whose real path stays
 * inside the folder; at most fileReadMaxBytes are returned; a file with NUL
 * bytes is refused as binary. Never throws.
 */
export async function readRepoSkillFile(skillDir: string, relPath: unknown): Promise<SkillFileRead> {
  const clean = cleanSkillFilePath(relPath);
  if (!clean.ok) return clean;
  let realDir: string;
  try { realDir = await fs.realpath(skillDir); } catch { return { ok: false, reason: 'the skill folder is no longer there' }; }
  let cur = realDir;
  let ino: number | undefined;
  for (let k = 0; k < clean.segments.length; k++) {
    cur = path.join(cur, clean.segments[k]);
    const st = await lstatOrNull(cur);
    if (!st) return { ok: false, reason: `no such file in the skill folder: ${clean.segments.join('/')}` };
    if (st.isSymbolicLink()) return { ok: false, reason: `${clean.segments.slice(0, k + 1).join('/')} is a symlink — refused` };
    const last = k === clean.segments.length - 1;
    if (!last && !st.isDirectory()) return { ok: false, reason: `${clean.segments.slice(0, k + 1).join('/')} is not a folder` };
    if (last && !st.isFile()) return { ok: false, reason: `${clean.segments.join('/')} is not a regular file` };
    if (last) ino = st.ino;
  }
  try {
    const real = await fs.realpath(cur);
    if (!isInside(real, realDir) || real === realDir) return { ok: false, reason: 'that path resolves outside the skill folder — refused' };
  } catch { return { ok: false, reason: 'could not resolve the path' }; }
  const shown = clean.segments.join('/');
  const read = await readNoFollow(cur, REPO_SKILL_LIMITS.fileReadMaxBytes, ino);
  if (!read.ok) return { ok: false, reason: `${shown}: ${read.error}` };
  if (read.buf.includes(0)) return { ok: false, reason: `${shown} looks binary — only text files can be read` };
  const truncated = read.size > read.buf.length;
  let content = read.buf.toString('utf8');
  // A cut may split a multi-byte character: drop the replacement char it leaves.
  if (truncated) content = content.replace(/\uFFFD$/, '');
  return { ok: true, path: shown, content, bytes: read.size, truncated };
}

/**
 * The files inside a skill folder (relative paths, SKILL.md excluded), for the
 * load_skill result: no symlinks followed, hidden entries skipped, bounded to
 * listMaxFiles entries and listMaxDepth levels. Never throws.
 */
export async function listSkillFiles(skillDir: string): Promise<{ files: string[]; more: boolean }> {
  const files: string[] = [];
  let more = false;
  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    if (depth > REPO_SKILL_LIMITS.listMaxDepth || more) return;
    let entries: import('fs').Dirent[];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { await walk(path.join(dir, e.name), r, depth + 1); continue; }
      if (!e.isFile() || r === 'SKILL.md') continue;
      if (files.length >= REPO_SKILL_LIMITS.listMaxFiles) { more = true; return; }
      files.push(r);
    }
  };
  await walk(skillDir, '', 1);
  return { files, more };
}

const CLIENT_SECRET_BASENAME_RE = /^(?:\.env(?:\..+)?|id_rsa|id_ed25519|id_ecdsa|\.npmrc|\.netrc|credentials)$/i;
const CLIENT_SECRET_EXT_RE = /\.(?:pem|key|p12|pfx)$/i;

function isClientSecretRelPath(rel: string): boolean {
  const parts = rel.split('/').filter(Boolean);
  if (parts.some((p) => p === '.ssh' || p === '.aws' || p === '.gnupg')) return true;
  if (parts.length >= 2 && parts[0] === '.digby' && parts[1] === 'secrets') return true;
  const base = parts[parts.length - 1] ?? '';
  return CLIENT_SECRET_BASENAME_RE.test(base) || CLIENT_SECRET_EXT_RE.test(base);
}

/** Read + parse one skill folder's SKILL.md over a clientWorkspace (`digby code --local` / `digby acp`). Never throws. */
export async function readClientSkillMd(
  reader: ClientRepoSkillReader,
  clientRelDir: string,
  fallbackName?: string,
): Promise<{ ok: true; skill: ParsedSkill } | { ok: false; error: string }> {
  const filePath = `${clientRelDir.replace(/\/+$/, '')}/SKILL.md`;
  try {
    const read = await reader.readFile(filePath);
    const bytes = Number.isFinite(read.bytes) ? read.bytes : Buffer.byteLength(read.content, 'utf8');
    if (bytes > SKILL_LIMITS.fileMaxBytes) {
      return { ok: false, error: `SKILL.md is ${bytes.toLocaleString('en-US')} bytes; the limit is ${SKILL_LIMITS.fileMaxBytes.toLocaleString('en-US')} (64 KB)` };
    }
    if (read.content.includes('\u0000')) {
      return { ok: false, error: 'SKILL.md looks binary — only UTF-8 text skills can be read' };
    }
    return parseSkillMd(read.content, { fallbackName: fallbackName && SKILL_NAME_RE.test(fallbackName) ? fallbackName : undefined });
  } catch (err: any) {
    const code = err?.code;
    if (code === 'not_found') return { ok: false, error: 'no SKILL.md in the folder' };
    if (code === 'symlink_escape' || code === 'outside_root') return { ok: false, error: 'SKILL.md resolves outside the checkout — refused' };
    return { ok: false, error: `SKILL.md could not be read (${err?.message || code || 'error'})` };
  }
}

/** Discover repository skills (`.digby/skills` then `.claude/skills`) over a clientWorkspace. Never throws. */
export async function discoverClientRepoSkills(
  reader: ClientRepoSkillReader,
  roots: readonly string[] = REPO_SKILL_ROOTS,
): Promise<RepoSkillDiscovery> {
  const out: RepoSkillDiscovery = { skills: [], problems: [] };
  const seen = new Map<string, RepoSkill>();

  for (const root of roots) {
    let entries: Array<{ name: string; type: string }>;
    try {
      entries = await reader.listDir(root);
    } catch {
      continue;
    }
    const folders = entries
      .filter((e) => typeof e?.name === 'string' && !e.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (folders.length > REPO_SKILL_LIMITS.maxDirsPerRoot) {
      out.problems.push({ path: root, reason: `${folders.length} entries — only the first ${REPO_SKILL_LIMITS.maxDirsPerRoot} are read` });
    }
    for (const e of folders.slice(0, REPO_SKILL_LIMITS.maxDirsPerRoot)) {
      const rel = `${root}/${e.name}`;
      if (e.type === 'symlink') {
        out.problems.push({ path: rel, reason: 'a symlink — refused' });
        continue;
      }
      if (e.type !== 'dir' && e.type !== 'directory') continue;
      if (e.name.includes('/') || e.name.includes('\\') || e.name === '..' || e.name === '.') continue;
      const parsed = await readClientSkillMd(reader, rel, e.name);
      if (!parsed.ok) {
        out.problems.push({ path: `${rel}/SKILL.md`, reason: parsed.error });
        continue;
      }
      const prior = seen.get(parsed.skill.name);
      if (prior) {
        out.problems.push({ path: `${rel}/SKILL.md`, reason: `skill "${parsed.skill.name}" is already defined in ${prior.root}/${prior.folder} — that one is used` });
        continue;
      }
      if (seen.size >= REPO_SKILL_LIMITS.maxSkills) {
        out.problems.push({ path: rel, reason: `more than ${REPO_SKILL_LIMITS.maxSkills} repository skills — the rest are ignored` });
        break;
      }
      const skill: RepoSkill = {
        name: parsed.skill.name,
        description: parsed.skill.description,
        ...(parsed.skill.whenToUse ? { whenToUse: parsed.skill.whenToUse } : {}),
        root,
        folder: e.name,
        dir: '',
        clientRelDir: rel,
        ignoredKeys: parsed.skill.ignoredKeys,
      };
      seen.set(skill.name, skill);
      out.skills.push(skill);
    }
  }
  return out;
}

/** Read one supporting file inside a local-checkout repository skill folder. Never throws. */
export async function readClientRepoSkillFile(
  reader: ClientRepoSkillReader,
  clientRelDir: string,
  relPath: unknown,
): Promise<SkillFileRead> {
  const clean = cleanSkillFilePath(relPath);
  if (!clean.ok) return clean;
  const relJoined = clean.segments.join('/');
  if (isClientSecretRelPath(relJoined)) {
    return { ok: false, reason: 'that is a secrets path (.env family, .digby/secrets, or a credential filename) — skill files never serve secrets' };
  }
  const target = `${clientRelDir.replace(/\/+$/, '')}/${relJoined}`;
  try {
    const read = await reader.readFile(target);
    if (read.content.includes('\u0000')) {
      return { ok: false, reason: `${relJoined} looks binary — only text files can be read` };
    }
    const buf = Buffer.from(read.content, 'utf8');
    const bytes = Math.max(buf.length, Number.isFinite(read.bytes) ? read.bytes : buf.length);
    const truncated = buf.length > REPO_SKILL_LIMITS.fileReadMaxBytes || bytes > REPO_SKILL_LIMITS.fileReadMaxBytes;
    let content = buf.length > REPO_SKILL_LIMITS.fileReadMaxBytes
      ? buf.subarray(0, REPO_SKILL_LIMITS.fileReadMaxBytes).toString('utf8')
      : read.content;
    if (truncated) content = content.replace(/\uFFFD$/, '');
    return { ok: true, path: relJoined, content, bytes, truncated };
  } catch (err: any) {
    const code = err?.code;
    if (code === 'not_found') return { ok: false, reason: `no such file in the skill folder: ${relJoined}` };
    if (code === 'symlink_escape' || code === 'outside_root') return { ok: false, reason: 'that path resolves outside the skill folder — refused' };
    if (code === 'binary') return { ok: false, reason: `${relJoined} looks binary — only text files can be read` };
    return { ok: false, reason: `${relJoined}: ${String(err?.message || code || 'could not be read').replace(/[\r\n]+/g, ' ')}` };
  }
}

/** List supporting files inside a local-checkout repository skill folder. Never throws. */
export async function listClientSkillFiles(
  reader: ClientRepoSkillReader,
  clientRelDir: string,
): Promise<{ files: string[]; more: boolean }> {
  const files: string[] = [];
  let more = false;
  const base = clientRelDir.replace(/\/+$/, '');
  const walk = async (rel: string, depth: number): Promise<void> => {
    if (depth > REPO_SKILL_LIMITS.listMaxDepth || more) return;
    let entries: Array<{ name: string; type: string }>;
    try {
      entries = await reader.listDir(rel ? `${base}/${rel}` : base);
    } catch {
      return;
    }
    for (const e of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e?.name || e.name.startsWith('.') || e.type === 'symlink') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.type === 'dir' || e.type === 'directory') {
        await walk(r, depth + 1);
        continue;
      }
      if (e.type !== 'file' || r === 'SKILL.md' || isClientSecretRelPath(r)) continue;
      if (files.length >= REPO_SKILL_LIMITS.listMaxFiles) {
        more = true;
        return;
      }
      files.push(r);
    }
  };
  await walk('', 1);
  return { files, more };
}
