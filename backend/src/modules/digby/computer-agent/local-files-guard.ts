/**
 * Fail-closed path & symlink security guard for Scoped Local-Folder Access
 * ("Cowork Mode" — G19).
 *
 * Pure leaf module: imports ONLY Node built-ins (`crypto`, `fs`, `path`).
 * Safe to import from keyless Jest tests, platform tool schemas, and route
 * validators without touching Prisma, Redis, or env.
 *
 * Security invariants:
 *  1. Default allowlist is EMPTY — nothing is accessible until the user
 *     explicitly adds folder(s) in Account settings.
 *  2. Root paths (`/`, `C:\`), bare home directories (`/Users/<name>`,
 *     `/home/<name>`, `C:\Users\<name>`), system directories (`/etc`,
 *     `/System`, `/usr`, `/var`, `/private`, `C:\Windows`, `C:\Program Files`,
 *     etc.), UNC shares (`\\host\share`), relative paths, NUL/control bytes,
 *     and `..` traversal segments are unconditionally refused.
 *  3. Sensitive subdirectories & secret files (`.ssh`, `.aws`, `.gnupg`,
 *     `.kube`, `.git/config`, `Library/Keychains`, `AppData/Local/Google/Chrome`,
 *     `Cookies`, `.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`,
 *     etc.) are rejected anywhere in the path — both lexically and after
 *     `fs.realpathSync` canonicalization.
 *  4. On disk (`resolveSafeLocalPath`), every allowlisted root and target is
 *     canonicalized via `fs.realpathSync` (or nearest existing ancestor for
 *     new write targets) and verified with a strict path-separator containment
 *     check, blocking both `..` traversal and symlink escapes. Symlinks at the
 *     write target leaf are refused outright.
 *  5. Hard byte, entry, search-match, and folder-count bounds cap every op.
 *  6. Zero shell execution; zero delete/rm/chmod/exec operations.
 */

import { createHmac, timingSafeEqual } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export const MAX_READ_BYTES = 256 * 1024;
export const MAX_WRITE_BYTES = 512 * 1024;
export const MAX_LIST_ENTRIES = 200;
export const MAX_SEARCH_MATCHES = 50;
export const MAX_ALLOWED_FOLDERS = 10;
export const MAX_SEARCH_FILES_SCANNED = 5_000;
export const MAX_SEARCH_DEPTH = 12;
export const MAX_SEARCH_FILE_BYTES = 512 * 1024;
export const ALLOWLIST_SIGNATURE_MAX_AGE_MS = 5 * 60 * 1_000;

export type LocalFolderAccessMode = 'read_only' | 'read_write';
export type LocalFileOperation = 'list' | 'read' | 'search' | 'write';

export interface AllowedLocalFolder {
  id: string;
  path: string;
  label?: string;
  mode: LocalFolderAccessMode;
  deviceId?: string | null;
  createdAt: string;
}

/** Minimal wire allowlist entry sent to a paired desktop agent. */
export interface WireAllowedFolder {
  path: string;
  mode: LocalFolderAccessMode;
}

export interface GuardError {
  ok: false;
  code:
    | 'empty_allowlist'
    | 'invalid_path'
    | 'forbidden_root'
    | 'sensitive_path'
    | 'outside_allowlist'
    | 'read_only_folder'
    | 'symlink_escape'
    | 'not_found'
    | 'too_large'
    | 'invalid_signature';
  error: string;
}

export interface LogicalPathOk {
  ok: true;
  normalizedPath: string;
  matchedFolder: WireAllowedFolder;
  style: 'posix' | 'windows';
}

export interface ResolvedDiskPathOk {
  ok: true;
  canonicalPath: string;
  matchedRoot: string;
  matchedFolder: WireAllowedFolder;
  exists: boolean;
}

// ── Path style & lexical normalization ───────────────────────────────────────

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const WIN_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/;
const WIN_UNC_RE = /^\\\\|^\/\//;
const WIN_DRIVE_ONLY_RE = /^[a-zA-Z]:$/;

export function detectPathStyle(rawPath: string): 'windows' | 'posix' | null {
  if (WIN_DRIVE_ABS_RE.test(rawPath)) return 'windows';
  if (rawPath.startsWith('/')) return 'posix';
  return null;
}

/** Infer the desktop OS from the user's allowed-folder path styles (ticket
 *  c416dbb5): a `C:\\Workspace` allowlist means the caller is on a Windows PC
 *  even when NO agent is paired, so the no-paired-agent error can name the
 *  Windows next step instead of telling a Windows user to pair "the Mac app".
 *  Mixed styles (Mac + Windows folders) or none ⇒ undefined → neutral copy. */
export function inferAllowedFolderPlatform(folders: Array<{ path?: unknown }>): 'windows' | 'macos' | undefined {
  let windows = false;
  let posix = false;
  for (const f of folders) {
    const style = detectPathStyle(typeof f?.path === 'string' ? f.path : '');
    if (style === 'windows') windows = true;
    else if (style === 'posix') posix = true;
  }
  if (windows && !posix) return 'windows';
  if (posix && !windows) return 'macos';
  return undefined;
}

/**
 * Validate raw syntax and normalize an absolute POSIX or Windows path into
 * canonical forward-slash segments without silently resolving `..`.
 * Rejects relative paths, UNC paths, NUL/control characters, `~`, and any
 * `.` or `..` traversal segment.
 */
export function normalizeAbsolutePath(
  rawInput: unknown,
): { ok: true; style: 'posix' | 'windows'; normalized: string; segments: string[]; driveLetter?: string } | GuardError {
  if (typeof rawInput !== 'string') {
    return { ok: false, code: 'invalid_path', error: 'Path must be a non-empty string.' };
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, code: 'invalid_path', error: 'Path must not be empty.' };
  }
  if (trimmed.length > 4096) {
    return { ok: false, code: 'invalid_path', error: 'Path exceeds maximum length (4096 chars).' };
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    return { ok: false, code: 'invalid_path', error: 'Path contains forbidden control or NUL characters.' };
  }
  if (WIN_UNC_RE.test(trimmed)) {
    return { ok: false, code: 'forbidden_root', error: 'Network/UNC paths are not permitted.' };
  }
  if (trimmed.startsWith('~')) {
    return {
      ok: false,
      code: 'invalid_path',
      error: 'Use a full absolute folder path (e.g. /Users/you/Documents/Work or C:\\Users\\you\\Documents\\Work) instead of ~.',
    };
  }
  if (WIN_DRIVE_ONLY_RE.test(trimmed)) {
    return { ok: false, code: 'forbidden_root', error: 'Drive root paths are not permitted.' };
  }

  const style = detectPathStyle(trimmed);
  if (!style) {
    return {
      ok: false,
      code: 'invalid_path',
      error: 'Path must be an absolute path (starting with / on macOS/Linux or a drive letter like C:\\ on Windows).',
    };
  }

  if (style === 'windows') {
    const driveLetter = trimmed[0].toUpperCase();
    const rest = trimmed.slice(2).replace(/\\/g, '/');
    const rawParts = rest.split('/').filter((s) => s.length > 0);
    for (const seg of rawParts) {
      if (seg === '..' || seg === '.') {
        return { ok: false, code: 'invalid_path', error: 'Path traversal segments ("." / "..") are not permitted.' };
      }
      // Block Windows alternate data streams (foo.txt:stream) or stray colons in segments
      if (seg.includes(':')) {
        return { ok: false, code: 'invalid_path', error: 'Windows alternate data streams or colons in path segments are not permitted.' };
      }
    }
    const normalized = rawParts.length === 0 ? `${driveLetter}:\\` : `${driveLetter}:\\${rawParts.join('\\')}`;
    return { ok: true, style: 'windows', normalized, segments: rawParts, driveLetter };
  }

  // POSIX path — reject backslashes to prevent mixed-separator confusion
  if (trimmed.includes('\\')) {
    return { ok: false, code: 'invalid_path', error: 'Backslashes are not permitted in POSIX paths.' };
  }
  const rawParts = trimmed.split('/').filter((s) => s.length > 0);
  for (const seg of rawParts) {
    if (seg === '..' || seg === '.') {
      return { ok: false, code: 'invalid_path', error: 'Path traversal segments ("." / "..") are not permitted.' };
    }
  }
  const normalized = rawParts.length === 0 ? '/' : `/${rawParts.join('/')}`;
  return { ok: true, style: 'posix', normalized, segments: rawParts };
}

// ── Forbidden root & system directories ──────────────────────────────────────

const FORBIDDEN_POSIX_TOP_DIRS = new Set([
  'etc',
  'system',
  'usr',
  'var',
  'private',
  'bin',
  'sbin',
  'lib',
  'lib64',
  'boot',
  'dev',
  'proc',
  'sys',
  'root',
  'library',
  'volumes',
]);

const FORBIDDEN_WINDOWS_TOP_DIRS = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'system volume information',
  '$recycle.bin',
  'recovery',
  'boot',
  'perflogs',
]);

/**
 * Reject root paths, system directories, and bare home directories.
 * Bare home roots (`/Users`, `/Users/<user>`, `/home`, `/home/<user>`,
 * `C:\Users`, `C:\Users\<user>`) are rejected so a user must pick a specific
 * subfolder (e.g. `/Users/alice/Documents/Reports`).
 */
export function checkForbiddenRootOrSystem(
  style: 'posix' | 'windows',
  segments: readonly string[],
): GuardError | null {
  if (segments.length === 0) {
    return { ok: false, code: 'forbidden_root', error: 'Filesystem root paths (/ or drive root) are not permitted.' };
  }
  const lower = segments.map((s) => s.toLowerCase());
  const first = lower[0];

  if (style === 'posix') {
    if (FORBIDDEN_POSIX_TOP_DIRS.has(first)) {
      return {
        ok: false,
        code: 'forbidden_root',
        error: `System directory "/${segments[0]}" is blocked for local folder access.`,
      };
    }
    // Reject bare /Users, /Users/<user>, /home, /home/<user> (must pick a subfolder inside home)
    if ((first === 'users' || first === 'home') && segments.length <= 2) {
      return {
        ok: false,
        code: 'forbidden_root',
        error: 'Granting your entire home directory is not permitted — choose a specific subfolder (e.g. Documents/Work).',
      };
    }
    return null;
  }

  // Windows
  if (FORBIDDEN_WINDOWS_TOP_DIRS.has(first)) {
    return {
      ok: false,
      code: 'forbidden_root',
      error: `System directory "${segments[0]}" is blocked for local folder access.`,
    };
  }
  if (first === 'users' && segments.length <= 2) {
    return {
      ok: false,
      code: 'forbidden_root',
      error: 'Granting your entire home directory is not permitted — choose a specific subfolder (e.g. C:\\Users\\you\\Documents\\Work).',
    };
  }
  return null;
}

// ── Sensitive subdirectories & secret filenames ──────────────────────────────

const SENSITIVE_EXACT_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.gitconfig',
  'cookies',
  'cookies-journal',
  'login data',
  'web data',
  'local state',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'authorized_keys',
  'known_hosts',
]);

const SENSITIVE_DOTENV_RE = /^\.env(?:\..+)?$/i;
const SENSITIVE_KEY_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$/i;

/** Multi-segment sensitive sequences (lowercased, contiguous match anywhere in path). */
const SENSITIVE_SUBPATH_SEQUENCES: readonly (readonly string[])[] = [
  ['.git', 'config'],
  ['.git', 'credentials'],
  ['.git', 'hooks'],
  ['library', 'keychains'],
  ['library', 'cookies'],
  ['library', 'safari'],
  ['library', 'application support', 'google', 'chrome'],
  ['library', 'application support', 'firefox'],
  ['appdata', 'local', 'google', 'chrome'],
  ['appdata', 'roaming', 'mozilla', 'firefox'],
  ['appdata', 'local', 'microsoft', 'edge'],
  ['appdata', 'local', 'microsoft', 'credentials'],
  ['appdata', 'roaming', 'microsoft', 'credentials'],
  ['appdata', 'roaming', 'microsoft', 'protect'],
];

function containsSegmentSequence(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || haystack.length < needle.length) return false;
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

export function isSensitiveSegmentName(segment: string): boolean {
  const low = segment.toLowerCase();
  if (SENSITIVE_EXACT_SEGMENTS.has(low)) return true;
  if (SENSITIVE_DOTENV_RE.test(segment)) return true;
  if (SENSITIVE_KEY_EXT_RE.test(segment)) return true;
  return false;
}

export function checkSensitiveSegments(segments: readonly string[]): GuardError | null {
  const lower = segments.map((s) => s.toLowerCase());
  for (let i = 0; i < segments.length; i++) {
    if (isSensitiveSegmentName(segments[i])) {
      return {
        ok: false,
        code: 'sensitive_path',
        error: `Access to sensitive path component "${segments[i]}" is blocked.`,
      };
    }
  }
  for (const seq of SENSITIVE_SUBPATH_SEQUENCES) {
    if (containsSegmentSequence(lower, seq)) {
      return {
        ok: false,
        code: 'sensitive_path',
        error: `Access to sensitive path "${seq.join('/')}" is blocked.`,
      };
    }
  }
  return null;
}

/**
 * Validate a candidate allowlisted folder root (used by REST API POST and
 * desktop agent allowlist verification).
 */
export function validateAllowedFolderPath(
  rawPath: unknown,
): { ok: true; normalizedPath: string; style: 'posix' | 'windows' } | GuardError {
  const norm = normalizeAbsolutePath(rawPath);
  if (!norm.ok) return norm;
  const rootErr = checkForbiddenRootOrSystem(norm.style, norm.segments);
  if (rootErr) return rootErr;
  const sensErr = checkSensitiveSegments(norm.segments);
  if (sensErr) return sensErr;
  return { ok: true, normalizedPath: norm.normalized, style: norm.style };
}

/** Strict separator-bounded lexical containment check on normalized paths. */
export function isLexicallyInsideRoot(
  style: 'posix' | 'windows',
  targetNorm: string,
  rootNorm: string,
): boolean {
  if (style === 'windows') {
    const t = targetNorm.toLowerCase();
    const r = rootNorm.toLowerCase();
    if (t === r) return true;
    const prefix = r.endsWith('\\') ? r : `${r}\\`;
    return t.startsWith(prefix);
  }
  if (targetNorm === rootNorm) return true;
  const prefix = rootNorm.endsWith('/') ? rootNorm : `${rootNorm}/`;
  return targetNorm.startsWith(prefix);
}

/**
 * Lexical (backend-side + pre-disk agent-side) validation of a requested
 * file/folder path against the user's allowlist.
 *
 * When multiple allowlisted folders match (e.g. a nested subfolder with
 * `read_write` inside a `read_only` parent or vice versa), the MOST SPECIFIC
 * (longest) matching folder governs access mode.
 */
export function validateLocalPathLexical(
  rawPath: unknown,
  allowedFolders: readonly WireAllowedFolder[],
  operation: LocalFileOperation,
): LogicalPathOk | GuardError {
  if (!Array.isArray(allowedFolders) || allowedFolders.length === 0) {
    return {
      ok: false,
      code: 'empty_allowlist',
      error:
        'No allowed local folders are configured. Add a folder in Account → Developer → Allowed local folders first.',
    };
  }

  const normTarget = normalizeAbsolutePath(rawPath);
  if (!normTarget.ok) return normTarget;

  const rootErr = checkForbiddenRootOrSystem(normTarget.style, normTarget.segments);
  if (rootErr) return rootErr;

  const sensErr = checkSensitiveSegments(normTarget.segments);
  if (sensErr) return sensErr;

  let bestMatch: { folder: WireAllowedFolder; rootNorm: string } | null = null;
  for (const folder of allowedFolders) {
    const validRoot = validateAllowedFolderPath(folder?.path);
    if (!validRoot.ok) continue;
    if (validRoot.style !== normTarget.style) continue;
    if (!isLexicallyInsideRoot(normTarget.style, normTarget.normalized, validRoot.normalizedPath)) continue;
    if (!bestMatch || validRoot.normalizedPath.length > bestMatch.rootNorm.length) {
      bestMatch = { folder: { path: validRoot.normalizedPath, mode: folder.mode === 'read_write' ? 'read_write' : 'read_only' }, rootNorm: validRoot.normalizedPath };
    }
  }

  if (!bestMatch) {
    return {
      ok: false,
      code: 'outside_allowlist',
      error: `Path "${normTarget.normalized}" is outside your allowed local folders.`,
    };
  }

  if (operation === 'write' && bestMatch.folder.mode !== 'read_write') {
    return {
      ok: false,
      code: 'read_only_folder',
      error: `Folder "${bestMatch.folder.path}" is configured as read-only — writing files is not permitted.`,
    };
  }

  return {
    ok: true,
    normalizedPath: normTarget.normalized,
    matchedFolder: bestMatch.folder,
    style: normTarget.style,
  };
}

// ── Real-filesystem canonicalization & symlink-escape guard ──────────────────

function isRealPathInsideRoot(canonicalTarget: string, canonicalRoot: string): boolean {
  const caseInsensitive = process.platform === 'win32';
  const t = caseInsensitive ? canonicalTarget.toLowerCase() : canonicalTarget;
  const r = caseInsensitive ? canonicalRoot.toLowerCase() : canonicalRoot;
  if (t === r) return true;
  const sep = path.sep;
  const prefix = r.endsWith(sep) ? r : `${r}${sep}`;
  return t.startsWith(prefix);
}

/**
 * Find the nearest existing ancestor directory of `targetPath` and compute the
 * canonical path by combining `fs.realpathSync(ancestor)` with the remaining
 * relative segments.
 */
function canonicalizeWithNearestAncestor(targetPath: string): { ok: true; canonical: string; exists: boolean } | GuardError {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      // Resolve target to check escape — callers can also forbid leaf symlinks on write.
      const real = fs.realpathSync(targetPath);
      return { ok: true, canonical: real, exists: true };
    }
    return { ok: true, canonical: fs.realpathSync(targetPath), exists: true };
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      return { ok: false, code: 'not_found', error: `Cannot access path: ${err?.message || String(err)}` };
    }
  }

  // Target does not exist — walk upward to nearest existing ancestor.
  const trailing: string[] = [];
  let cursor = targetPath;
  for (let depth = 0; depth < 256; depth++) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return { ok: false, code: 'not_found', error: 'No existing ancestor directory found for target path.' };
    }
    trailing.unshift(path.basename(cursor));
    cursor = parent;
    try {
      const parentReal = fs.realpathSync(cursor);
      return { ok: true, canonical: path.join(parentReal, ...trailing), exists: false };
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        return { ok: false, code: 'not_found', error: `Cannot access ancestor directory: ${err?.message || String(err)}` };
      }
    }
  }
  return { ok: false, code: 'invalid_path', error: 'Path nesting depth exceeds safety bound.' };
}

/**
 * Disk-enforced path resolution using `fs.realpathSync`:
 *  1. Runs full lexical validation (non-empty allowlist, no `..`, no forbidden
 *     roots, no sensitive segments, mode check).
 *  2. Canonicalizes every valid existing allowlisted root via `fs.realpathSync`.
 *  3. Canonicalizes the target via `fs.realpathSync` (or nearest existing
 *     ancestor for non-existent write targets).
 *  4. Refuses writing directly through a symlink leaf.
 *  5. Re-checks forbidden roots and sensitive segments on the CANONICAL path
 *     (catches symlinks pointing into `.ssh`, `.env`, `/etc`, etc.).
 *  6. Verifies strict path-separator containment inside a canonical allowlisted
 *     root with sufficient access mode (`read_write` for writes).
 */
export function resolveSafeLocalPath(
  rawPath: unknown,
  allowedFolders: readonly WireAllowedFolder[],
  operation: LocalFileOperation,
): ResolvedDiskPathOk | GuardError {
  const lexical = validateLocalPathLexical(rawPath, allowedFolders, operation);
  if (!lexical.ok) return lexical;

  // Canonicalize all existing, guard-valid allowlisted roots on disk.
  const canonicalRoots: Array<{ root: string; folder: WireAllowedFolder }> = [];
  for (const folder of allowedFolders) {
    const valid = validateAllowedFolderPath(folder?.path);
    if (!valid.ok) continue;
    try {
      const realRoot = fs.realpathSync(valid.normalizedPath);
      const normRealRoot = normalizeAbsolutePath(realRoot);
      if (!normRealRoot.ok) continue;
      if (checkForbiddenRootOrSystem(normRealRoot.style, normRealRoot.segments)) continue;
      if (checkSensitiveSegments(normRealRoot.segments)) continue;
      canonicalRoots.push({
        root: realRoot,
        folder: { path: valid.normalizedPath, mode: folder.mode === 'read_write' ? 'read_write' : 'read_only' },
      });
    } catch {
      // Allowlisted folder does not exist on this device — cannot match.
    }
  }

  if (canonicalRoots.length === 0) {
    return {
      ok: false,
      code: 'not_found',
      error: 'None of your allowed local folders exist on this device.',
    };
  }

  // Refuse writing directly onto a symlink leaf (prevents symlink overwrite tricks).
  if (operation === 'write') {
    try {
      const lstat = fs.lstatSync(lexical.normalizedPath);
      if (lstat.isSymbolicLink()) {
        return {
          ok: false,
          code: 'symlink_escape',
          error: 'Refusing to write through a symbolic link.',
        };
      }
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        return { ok: false, code: 'not_found', error: `Cannot inspect target path: ${err?.message || String(err)}` };
      }
    }
  }

  const resolved = canonicalizeWithNearestAncestor(lexical.normalizedPath);
  if (!resolved.ok) return resolved;

  if (operation !== 'write' && !resolved.exists) {
    return { ok: false, code: 'not_found', error: `Path does not exist: "${lexical.normalizedPath}".` };
  }

  // Re-validate the canonicalized target against forbidden roots & sensitive paths.
  const normCanon = normalizeAbsolutePath(resolved.canonical);
  if (!normCanon.ok) return normCanon;
  const canonRootErr = checkForbiddenRootOrSystem(normCanon.style, normCanon.segments);
  if (canonRootErr) {
    return { ok: false, code: 'symlink_escape', error: `Resolved path escapes into a blocked system location.` };
  }
  const canonSensErr = checkSensitiveSegments(normCanon.segments);
  if (canonSensErr) return canonSensErr;

  // Pick the most specific (longest) canonical root containing the canonical target.
  let best: { root: string; folder: WireAllowedFolder } | null = null;
  for (const entry of canonicalRoots) {
    if (!isRealPathInsideRoot(resolved.canonical, entry.root)) continue;
    if (!best || entry.root.length > best.root.length) best = entry;
  }

  if (!best) {
    return {
      ok: false,
      code: 'symlink_escape',
      error: `Resolved path escapes outside your allowed local folders.`,
    };
  }

  if (operation === 'write' && best.folder.mode !== 'read_write') {
    return {
      ok: false,
      code: 'read_only_folder',
      error: `Folder "${best.folder.path}" is configured as read-only — writing files is not permitted.`,
    };
  }

  return {
    ok: true,
    canonicalPath: resolved.canonical,
    matchedRoot: best.root,
    matchedFolder: best.folder,
    exists: resolved.exists,
  };
}

// ── HMAC-SHA256 allowlist envelope signing (backend → paired desktop agent) ──

function canonicalAllowlistPayload(allowedFolders: readonly WireAllowedFolder[], issuedAt: number): string {
  const normalized = allowedFolders.map((f) => ({
    path: String(f.path),
    mode: f.mode === 'read_write' ? 'read_write' : 'read_only',
  }));
  return JSON.stringify({ v: 1, issuedAt: Math.trunc(issuedAt), allowedFolders: normalized });
}

/**
 * Sign the per-dispatch allowlist with the paired agent's tokenHash so a
 * desktop agent can cryptographically verify the allowlist came from the
 * authenticated backend and is fresh (prevents replay after folder removal).
 */
export function signLocalFoldersAllowlist(
  allowedFolders: readonly WireAllowedFolder[],
  signingKey: string,
  issuedAt: number = Date.now(),
): { allowedFolders: WireAllowedFolder[]; allowlistIssuedAt: number; allowlistSig: string } {
  const clean: WireAllowedFolder[] = allowedFolders.map((f) => ({
    path: String(f.path),
    mode: f.mode === 'read_write' ? 'read_write' : 'read_only',
  }));
  const ts = Math.trunc(issuedAt);
  const sig = createHmac('sha256', signingKey).update(canonicalAllowlistPayload(clean, ts)).digest('hex');
  return { allowedFolders: clean, allowlistIssuedAt: ts, allowlistSig: sig };
}

export function verifyLocalFoldersAllowlist(
  allowedFolders: readonly WireAllowedFolder[],
  signingKey: string,
  issuedAt: unknown,
  sig: unknown,
  now: number = Date.now(),
): { ok: true } | GuardError {
  if (!signingKey) {
    return { ok: false, code: 'invalid_signature', error: 'Missing agent signing key.' };
  }
  if (typeof issuedAt !== 'number' || !Number.isFinite(issuedAt)) {
    return { ok: false, code: 'invalid_signature', error: 'Missing or invalid allowlist timestamp.' };
  }
  if (Math.abs(now - issuedAt) > ALLOWLIST_SIGNATURE_MAX_AGE_MS) {
    return { ok: false, code: 'invalid_signature', error: 'Allowlist signature has expired — retry the request.' };
  }
  if (typeof sig !== 'string' || !/^[0-9a-f]{64}$/i.test(sig)) {
    return { ok: false, code: 'invalid_signature', error: 'Missing or malformed allowlist signature.' };
  }
  const expected = createHmac('sha256', signingKey)
    .update(canonicalAllowlistPayload(allowedFolders, issuedAt))
    .digest('hex');
  const a = Buffer.from(sig.toLowerCase(), 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, code: 'invalid_signature', error: 'Allowlist signature verification failed.' };
  }
  return { ok: true };
}
