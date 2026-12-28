/**
 * Scoped Local-Folder Access ("Cowork Mode" — G19) for the Digby macOS agent.
 *
 * Strictly allowlisted, fail-closed local file handlers:
 *   - local_list_files
 *   - local_read_file
 *   - local_search_files
 *   - local_write_file
 *
 * Security invariants enforced locally BEFORE any filesystem call:
 *  1. Default allowlist is EMPTY — refuses every operation unless at least one
 *     valid allowlisted folder is supplied (and cryptographically signed by
 *     the backend when a signingKey is present).
 *  2. Unconditionally blocks root paths, bare home directories, system paths
 *     (`/`, `/etc`, `/System`, `/usr`, `/var`, `/private`, `C:\Windows`,
 *     `C:\Program Files`, etc.), UNC paths, relative paths, NUL/control bytes,
 *     and `.`/`..` traversal segments.
 *  3. Unconditionally blocks sensitive subdirectories & secret files anywhere
 *     in the path (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.git/config`,
 *     `Library/Keychains`, `AppData/Local/Google/Chrome`, `Cookies`, `.env`,
 *     `.env.*`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`, etc.) — both before
 *     and after `fs.realpathSync` resolution.
 *  4. Canonicalizes allowlisted roots and target paths via `fs.realpathSync`
 *     (nearest existing ancestor for new write targets) to prevent symlink
 *     escapes; refuses writing through a symbolic link leaf.
 *  5. Enforces hard byte, entry, search-match, depth, and folder-count caps.
 *  6. Zero shell execution; zero delete/rm/chmod/exec operations.
 */

import { createHash, createHmac, timingSafeEqual } from 'crypto';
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

export interface WireAllowedFolder {
  path: string;
  mode: LocalFolderAccessMode;
}

export interface LocalFileErrorResult {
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
    | 'invalid_signature'
    | 'invalid_argument'
    | 'io_error';
  error: string;
}

export interface LocalFileExecOptions {
  /** SHA-256 hex digest of the agent bearer token (= backend `tokenHash`).
   *  When supplied, every request MUST carry a fresh valid `allowlistSig`. */
  signingKey?: string;
  now?: () => number;
}

export function signingKeyFromAgentToken(agentToken: string | null | undefined): string | undefined {
  const t = String(agentToken ?? '').trim();
  if (!t) return undefined;
  return createHash('sha256').update(t).digest('hex');
}

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const WIN_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/;
const WIN_UNC_RE = /^\\\\|^\/\//;
const WIN_DRIVE_ONLY_RE = /^[a-zA-Z]:$/;

const FORBIDDEN_POSIX_TOP_DIRS = new Set([
  'etc', 'system', 'usr', 'var', 'private', 'bin', 'sbin',
  'lib', 'lib64', 'boot', 'dev', 'proc', 'sys', 'root', 'library', 'volumes',
]);

const FORBIDDEN_WINDOWS_TOP_DIRS = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata',
  'system volume information', '$recycle.bin', 'recovery', 'boot', 'perflogs',
]);

const SENSITIVE_EXACT_SEGMENTS = new Set([
  '.ssh', '.aws', '.gnupg', '.kube', '.docker', '.npmrc', '.netrc', '.pypirc', '.gitconfig',
  'cookies', 'cookies-journal', 'login data', 'web data', 'local state',
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'authorized_keys', 'known_hosts',
]);

const SENSITIVE_DOTENV_RE = /^\.env(?:\..+)?$/i;
const SENSITIVE_KEY_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$/i;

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

const SKIP_SEARCH_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache']);

/** Escape a configured path for human-readable warning/error text only (never for the structured `folders` field). */
export function escapePathForText(rawPath: string): string {
  return JSON.stringify(String(rawPath)).replace(/[\\`*_[\]<>=#~|]/g, (c) => `\\${c}`);
}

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

export function normalizeAbsolutePath(
  rawInput: unknown,
): { ok: true; style: 'posix' | 'windows'; normalized: string; segments: string[] } | LocalFileErrorResult {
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
    return { ok: false, code: 'invalid_path', error: 'Use a full absolute folder path instead of ~.' };
  }
  if (WIN_DRIVE_ONLY_RE.test(trimmed)) {
    return { ok: false, code: 'forbidden_root', error: 'Drive root paths are not permitted.' };
  }

  if (WIN_DRIVE_ABS_RE.test(trimmed)) {
    const drive = trimmed[0].toUpperCase();
    const rawParts = trimmed.slice(2).replace(/\\/g, '/').split('/').filter((s) => s.length > 0);
    for (const seg of rawParts) {
      if (seg === '..' || seg === '.') {
        return { ok: false, code: 'invalid_path', error: 'Path traversal segments ("." / "..") are not permitted.' };
      }
      if (seg.includes(':')) {
        return { ok: false, code: 'invalid_path', error: 'Alternate data streams or colons in path segments are not permitted.' };
      }
    }
    const normalized = rawParts.length === 0 ? `${drive}:\\` : `${drive}:\\${rawParts.join('\\')}`;
    return { ok: true, style: 'windows', normalized, segments: rawParts };
  }

  if (!trimmed.startsWith('/')) {
    return { ok: false, code: 'invalid_path', error: 'Path must be an absolute path.' };
  }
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

function checkForbiddenRootOrSystem(style: 'posix' | 'windows', segments: readonly string[]): LocalFileErrorResult | null {
  if (segments.length === 0) {
    return { ok: false, code: 'forbidden_root', error: 'Filesystem root paths are not permitted.' };
  }
  const first = segments[0].toLowerCase();
  if (style === 'posix') {
    if (FORBIDDEN_POSIX_TOP_DIRS.has(first)) {
      return { ok: false, code: 'forbidden_root', error: `System directory ${escapePathForText(`/${segments[0]}`)} is blocked.` };
    }
    if ((first === 'users' || first === 'home') && segments.length <= 2) {
      return { ok: false, code: 'forbidden_root', error: 'Granting an entire home directory is not permitted — choose a specific subfolder.' };
    }
    return null;
  }
  if (FORBIDDEN_WINDOWS_TOP_DIRS.has(first)) {
    return { ok: false, code: 'forbidden_root', error: `System directory ${escapePathForText(segments[0])} is blocked.` };
  }
  if (first === 'users' && segments.length <= 2) {
    return { ok: false, code: 'forbidden_root', error: 'Granting an entire home directory is not permitted — choose a specific subfolder.' };
  }
  return null;
}

function checkSensitiveSegments(segments: readonly string[]): LocalFileErrorResult | null {
  const lower = segments.map((s) => s.toLowerCase());
  for (const seg of segments) {
    if (isSensitiveSegmentName(seg)) {
      return { ok: false, code: 'sensitive_path', error: `Access to sensitive path component "${seg}" is blocked.` };
    }
  }
  for (const seq of SENSITIVE_SUBPATH_SEQUENCES) {
    if (containsSegmentSequence(lower, seq)) {
      return { ok: false, code: 'sensitive_path', error: `Access to sensitive path "${seq.join('/')}" is blocked.` };
    }
  }
  return null;
}

export function validateAllowedFolderPath(
  rawPath: unknown,
): { ok: true; normalizedPath: string; style: 'posix' | 'windows' } | LocalFileErrorResult {
  const norm = normalizeAbsolutePath(rawPath);
  if (!norm.ok) return norm;
  const rootErr = checkForbiddenRootOrSystem(norm.style, norm.segments);
  if (rootErr) return rootErr;
  const sensErr = checkSensitiveSegments(norm.segments);
  if (sensErr) return sensErr;
  return { ok: true, normalizedPath: norm.normalized, style: norm.style };
}

function isRealPathInsideRoot(canonicalTarget: string, canonicalRoot: string): boolean {
  const ci = process.platform === 'win32';
  const t = ci ? canonicalTarget.toLowerCase() : canonicalTarget;
  const r = ci ? canonicalRoot.toLowerCase() : canonicalRoot;
  if (t === r) return true;
  const sep = path.sep;
  const prefix = r.endsWith(sep) ? r : `${r}${sep}`;
  return t.startsWith(prefix);
}

function canonicalAllowlistPayload(allowedFolders: readonly WireAllowedFolder[], issuedAt: number): string {
  const clean = allowedFolders.map((f) => ({
    path: String(f.path),
    mode: f.mode === 'read_write' ? 'read_write' : 'read_only',
  }));
  return JSON.stringify({ v: 1, issuedAt: Math.trunc(issuedAt), allowedFolders: clean });
}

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
): { ok: true } | LocalFileErrorResult {
  if (!signingKey) {
    return { ok: false, code: 'invalid_signature', error: 'Missing agent signing key.' };
  }
  if (typeof issuedAt !== 'number' || !Number.isFinite(issuedAt)) {
    return { ok: false, code: 'invalid_signature', error: 'Missing or invalid allowlist timestamp.' };
  }
  if (Math.abs(now - issuedAt) > ALLOWLIST_SIGNATURE_MAX_AGE_MS) {
    return { ok: false, code: 'invalid_signature', error: 'Allowlist signature has expired.' };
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

function parseAllowlistFromParams(
  params: Record<string, unknown>,
  opts?: LocalFileExecOptions,
): { ok: true; folders: WireAllowedFolder[] } | LocalFileErrorResult {
  const raw = params.allowedFolders;
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      ok: false,
      code: 'empty_allowlist',
      error: 'No allowed local folders configured — refusing access.',
    };
  }
  if (raw.length > MAX_ALLOWED_FOLDERS) {
    return {
      ok: false,
      code: 'too_large',
      error: `Allowlist exceeds maximum of ${MAX_ALLOWED_FOLDERS} folders.`,
    };
  }
  const folders: WireAllowedFolder[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.path !== 'string') continue;
    folders.push({
      path: rec.path,
      mode: rec.mode === 'read_write' ? 'read_write' : 'read_only',
    });
  }
  if (folders.length === 0) {
    return { ok: false, code: 'empty_allowlist', error: 'No allowed local folders configured — refusing access.' };
  }
  if (opts?.signingKey) {
    const v = verifyLocalFoldersAllowlist(
      folders,
      opts.signingKey,
      params.allowlistIssuedAt,
      params.allowlistSig,
      opts.now ? opts.now() : Date.now(),
    );
    if (!v.ok) return v;
  }
  return { ok: true, folders };
}

interface CanonicalRootEntry {
  root: string;
  folder: WireAllowedFolder;
}

/**
 * Why one configured folder is or is not usable on THIS device.
 *   ok              — resolves to a readable canonical directory
 *   missing         — the path does not exist on this device (ENOENT)
 *   not_accessible  — the path exists but cannot be resolved (EACCES, EPERM, …)
 *   rejected        — refused by the path policy (invalid, system, or sensitive)
 */
export type AllowedFolderStatus = 'ok' | 'missing' | 'not_accessible' | 'rejected';

export interface AllowedFolderReport {
  path: string;
  mode: LocalFolderAccessMode;
  status: AllowedFolderStatus;
  /** Filesystem error code (for missing / not_accessible) or policy code (for rejected). */
  reason?: string;
}

interface InspectedFolder {
  report: AllowedFolderReport;
  entry: CanonicalRootEntry | null;
}

function inspectAllowedFolders(allowedFolders: readonly WireAllowedFolder[]): InspectedFolder[] {
  const out: InspectedFolder[] = [];
  for (const folder of allowedFolders) {
    const wire: WireAllowedFolder = { path: folder.path, mode: folder.mode };
    const valid = validateAllowedFolderPath(folder.path);
    if (!valid.ok) {
      out.push({ report: { ...wire, status: 'rejected', reason: valid.code }, entry: null });
      continue;
    }
    const normalized: WireAllowedFolder = { path: valid.normalizedPath, mode: folder.mode };
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(valid.normalizedPath);
    } catch (err: any) {
      const status: AllowedFolderStatus = err?.code === 'ENOENT' ? 'missing' : 'not_accessible';
      out.push({ report: { ...normalized, status, reason: String(err?.code || 'error') }, entry: null });
      continue;
    }
    // Policy first: a disallowed target is rejected on its canonical path BEFORE it is read,
    // so an unreadable `.ssh` alias reports rejected/sensitive_path, never not_accessible.
    const normReal = normalizeAbsolutePath(realRoot);
    let policyCode: string | null = 'invalid_path';
    if (normReal.ok && !checkForbiddenRootOrSystem(normReal.style, normReal.segments)) {
      policyCode = checkSensitiveSegments(normReal.segments) ? 'sensitive_path' : null;
    }
    if (!normReal.ok || policyCode) {
      out.push({ report: { ...normalized, status: 'rejected', reason: policyCode ?? 'invalid_path' }, entry: null });
      continue;
    }
    // realpath only RESOLVES the path: prove the root is a directory this agent can actually list.
    let probeCode: string | null = null;
    try {
      if (!fs.statSync(realRoot).isDirectory()) probeCode = 'not_a_directory';
      else fs.readdirSync(realRoot);
    } catch (err: any) {
      probeCode = String(err?.code || 'error');
    }
    if (probeCode) {
      const status: AllowedFolderStatus = probeCode === 'ENOENT' ? 'missing' : probeCode === 'not_a_directory' ? 'rejected' : 'not_accessible';
      out.push({ report: { ...normalized, status, reason: probeCode }, entry: null });
      continue;
    }
    out.push({ report: { ...normalized, status: 'ok' }, entry: { root: realRoot, folder: normalized } });
  }
  return out;
}

function resolveCanonicalRoots(allowedFolders: readonly WireAllowedFolder[]): CanonicalRootEntry[] {
  return inspectAllowedFolders(allowedFolders)
    .map((f) => f.entry)
    .filter((e): e is CanonicalRootEntry => e !== null);
}

/** "N of M cannot be used …" warning when some configured folders are unusable; undefined when all are fine. */
function unusableFoldersWarning(folders: readonly AllowedFolderReport[]): string | undefined {
  const unusable = folders.filter((f) => f.status !== 'ok');
  if (unusable.length === 0) return undefined;
  return `Allowed local folders are configured, but ${unusable.length} of ${folders.length} cannot be used on this device: ${describeFolderSetbacks(unusable)}`;
}

function describeFolderSetbacks(unusable: readonly AllowedFolderReport[]): string {
  return unusable
    .map((r) => `${escapePathForText(r.path)} (${r.status === 'missing' ? 'missing on this device' : r.status === 'not_accessible' ? 'not accessible on this device' : 'not allowed'}${r.reason ? `: ${r.reason}` : ''})`)
    .join('; ');
}

/** Error text naming every configured folder this device cannot use, and why. */
export function describeUnusableFolders(allowedFolders: readonly WireAllowedFolder[]): string {
  const unusable = inspectAllowedFolders(allowedFolders).map((f) => f.report).filter((r) => r.status !== 'ok');
  return `Allowed local folders are configured, but none can be used on this device. ${describeFolderSetbacks(unusable)}`;
}

function canonicalizeTarget(targetPath: string): { ok: true; canonical: string; exists: boolean } | LocalFileErrorResult {
  try {
    fs.lstatSync(targetPath);
    return { ok: true, canonical: fs.realpathSync(targetPath), exists: true };
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      return { ok: false, code: 'not_found', error: `Cannot access path: ${err?.message || String(err)}` };
    }
  }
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

export function resolveSafeLocalPath(
  rawPath: unknown,
  allowedFolders: readonly WireAllowedFolder[],
  operation: LocalFileOperation,
): { ok: true; canonicalPath: string; matchedRoot: string; matchedFolder: WireAllowedFolder; exists: boolean } | LocalFileErrorResult {
  if (!Array.isArray(allowedFolders) || allowedFolders.length === 0) {
    return { ok: false, code: 'empty_allowlist', error: 'No allowed local folders configured — refusing access.' };
  }

  const normTarget = normalizeAbsolutePath(rawPath);
  if (!normTarget.ok) return normTarget;
  const rootErr = checkForbiddenRootOrSystem(normTarget.style, normTarget.segments);
  if (rootErr) return rootErr;
  const sensErr = checkSensitiveSegments(normTarget.segments);
  if (sensErr) return sensErr;

  const roots = resolveCanonicalRoots(allowedFolders);
  if (roots.length === 0) {
    return { ok: false, code: 'not_found', error: describeUnusableFolders(allowedFolders) };
  }

  if (operation === 'write') {
    try {
      const st = fs.lstatSync(normTarget.normalized);
      if (st.isSymbolicLink()) {
        return { ok: false, code: 'symlink_escape', error: 'Refusing to write through a symbolic link.' };
      }
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        return { ok: false, code: 'not_found', error: `Cannot inspect target path: ${err?.message || String(err)}` };
      }
    }
  }

  const resolved = canonicalizeTarget(normTarget.normalized);
  if (!resolved.ok) return resolved;

  if (operation !== 'write' && !resolved.exists) {
    return { ok: false, code: 'not_found', error: `Path does not exist: "${normTarget.normalized}".` };
  }

  const normCanon = normalizeAbsolutePath(resolved.canonical);
  if (!normCanon.ok) return normCanon;
  if (checkForbiddenRootOrSystem(normCanon.style, normCanon.segments)) {
    return { ok: false, code: 'symlink_escape', error: 'Resolved path escapes into a blocked system location.' };
  }
  const canonSens = checkSensitiveSegments(normCanon.segments);
  if (canonSens) return canonSens;

  let best: CanonicalRootEntry | null = null;
  for (const entry of roots) {
    if (!isRealPathInsideRoot(resolved.canonical, entry.root)) continue;
    if (!best || entry.root.length > best.root.length) best = entry;
  }

  if (!best) {
    return { ok: false, code: 'symlink_escape', error: 'Resolved path escapes outside your allowed local folders.' };
  }

  if (operation === 'write' && best.folder.mode !== 'read_write') {
    return { ok: false, code: 'read_only_folder', error: `Folder "${best.folder.path}" is configured as read-only.` };
  }

  return {
    ok: true,
    canonicalPath: resolved.canonical,
    matchedRoot: best.root,
    matchedFolder: best.folder,
    exists: resolved.exists,
  };
}

// ── File Handlers ────────────────────────────────────────────────────────────

function clampInt(raw: unknown, def: number, min: number, max: number): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : def;
  return Math.min(max, Math.max(min, n));
}

function isSafeDescendantEntry(fullPath: string, canonicalRoot: string): { ok: true; realPath: string; stat: fs.Stats } | null {
  try {
    const lstat = fs.lstatSync(fullPath);
    const realPath = lstat.isSymbolicLink() ? fs.realpathSync(fullPath) : fullPath;
    if (!isRealPathInsideRoot(realPath, canonicalRoot)) return null;
    const norm = normalizeAbsolutePath(realPath);
    if (!norm.ok) return null;
    if (checkForbiddenRootOrSystem(norm.style, norm.segments)) return null;
    if (checkSensitiveSegments(norm.segments)) return null;
    const stat = lstat.isSymbolicLink() ? fs.statSync(realPath) : lstat;
    return { ok: true, realPath, stat };
  } catch {
    return null;
  }
}

export function localListFiles(params: Record<string, unknown>, opts?: LocalFileExecOptions): Record<string, unknown> {
  const allow = parseAllowlistFromParams(params, opts);
  if (!allow.ok) return { ...allow };

  const rawPath = typeof params.path === 'string' ? params.path.trim() : '';
  const limit = clampInt(params.limit, MAX_LIST_ENTRIES, 1, MAX_LIST_ENTRIES);

  if (!rawPath) {
    const roots = resolveCanonicalRoots(allow.folders);
    const entries = roots.slice(0, limit).map((r) => ({
      name: path.basename(r.root) || r.root,
      path: r.root,
      kind: 'directory',
      mode: r.folder.mode,
    }));
    const folders: AllowedFolderReport[] = inspectAllowedFolders(allow.folders).map((f) => f.report);
    const warning = unusableFoldersWarning(folders);
    return {
      ok: true,
      path: null,
      entries,
      count: entries.length,
      truncated: roots.length > limit,
      folders,
      ...(warning ? { warning } : {}),
    };
  }

  const resolved = resolveSafeLocalPath(rawPath, allow.folders, 'list');
  if (!resolved.ok) return { ...resolved };

  let dirStat: fs.Stats;
  try {
    dirStat = fs.statSync(resolved.canonicalPath);
  } catch (e: any) {
    return { ok: false, code: 'not_found', error: e?.message || 'Cannot stat directory.' };
  }
  if (!dirStat.isDirectory()) {
    return { ok: false, code: 'invalid_argument', error: 'Target path is not a directory.' };
  }

  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(resolved.canonicalPath, { withFileTypes: true });
  } catch (e: any) {
    return { ok: false, code: 'io_error', error: `Failed to read directory: ${e?.message || String(e)}` };
  }

  dirents.sort((a, b) => a.name.localeCompare(b.name));
  const entries: Array<{ name: string; path: string; kind: 'file' | 'directory'; sizeBytes?: number; modifiedAt?: string }> = [];
  let truncated = false;

  for (const d of dirents) {
    if (isSensitiveSegmentName(d.name)) continue;
    const childPath = path.join(resolved.canonicalPath, d.name);
    const safe = isSafeDescendantEntry(childPath, resolved.matchedRoot);
    if (!safe) continue;
    if (!safe.stat.isFile() && !safe.stat.isDirectory()) continue;
    if (entries.length >= limit) {
      truncated = true;
      break;
    }
    entries.push({
      name: d.name,
      path: childPath,
      kind: safe.stat.isDirectory() ? 'directory' : 'file',
      ...(safe.stat.isFile() ? { sizeBytes: safe.stat.size } : {}),
      modifiedAt: safe.stat.mtime.toISOString(),
    });
  }

  return {
    ok: true,
    path: resolved.canonicalPath,
    mode: resolved.matchedFolder.mode,
    entries,
    count: entries.length,
    truncated,
  };
}

export function localReadFile(params: Record<string, unknown>, opts?: LocalFileExecOptions): Record<string, unknown> {
  const allow = parseAllowlistFromParams(params, opts);
  if (!allow.ok) return { ...allow };

  const resolved = resolveSafeLocalPath(params.path, allow.folders, 'read');
  if (!resolved.ok) return { ...resolved };

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved.canonicalPath);
  } catch (e: any) {
    return { ok: false, code: 'not_found', error: e?.message || 'Cannot stat file.' };
  }
  if (!stat.isFile()) {
    return { ok: false, code: 'invalid_argument', error: 'Target path is not a regular file.' };
  }

  const maxBytes = clampInt(params.maxBytes, MAX_READ_BYTES, 1, MAX_READ_BYTES);
  const offsetBytes = clampInt(params.offsetBytes, 0, 0, Math.max(0, stat.size));
  const toRead = Math.min(maxBytes + 1, Math.max(0, stat.size - offsetBytes));
  const buf = Buffer.alloc(toRead);
  let bytesReadTotal = 0;

  let fd: number | null = null;
  try {
    fd = fs.openSync(resolved.canonicalPath, 'r');
    if (toRead > 0) {
      bytesReadTotal = fs.readSync(fd, buf, 0, toRead, offsetBytes);
    }
  } catch (e: any) {
    return { ok: false, code: 'io_error', error: `Failed to read file: ${e?.message || String(e)}` };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }

  const truncated = bytesReadTotal > maxBytes || offsetBytes + bytesReadTotal < stat.size;
  const slice = buf.subarray(0, Math.min(bytesReadTotal, maxBytes));
  // Refuse binary payloads containing NUL bytes
  if (slice.includes(0)) {
    return {
      ok: false,
      code: 'invalid_argument',
      error: 'File appears to be binary and cannot be read as UTF-8 text.',
    };
  }

  return {
    ok: true,
    path: resolved.canonicalPath,
    sizeBytes: stat.size,
    offsetBytes,
    bytesRead: slice.length,
    truncated,
    content: slice.toString('utf8'),
  };
}

export function localSearchFiles(params: Record<string, unknown>, opts?: LocalFileExecOptions): Record<string, unknown> {
  const allow = parseAllowlistFromParams(params, opts);
  if (!allow.ok) return { ...allow };

  const query = typeof params.query === 'string' ? params.query.trim() : '';
  if (!query) {
    return { ok: false, code: 'invalid_argument', error: 'query must be a non-empty string.' };
  }
  if (query.length > 200) {
    return { ok: false, code: 'invalid_argument', error: 'query must be 200 characters or fewer.' };
  }

  const maxMatches = clampInt(params.maxMatches, MAX_SEARCH_MATCHES, 1, MAX_SEARCH_MATCHES);
  const filenameOnly = params.filenameOnly === true;
  const needle = query.toLowerCase();

  const startRoots: Array<{ dir: string; canonicalRoot: string }> = [];
  let searchWarning: string | undefined;
  const rawPath = typeof params.path === 'string' ? params.path.trim() : '';
  if (rawPath) {
    const resolved = resolveSafeLocalPath(rawPath, allow.folders, 'search');
    if (!resolved.ok) return { ...resolved };
    let st: fs.Stats;
    try { st = fs.statSync(resolved.canonicalPath); } catch (e: any) {
      return { ok: false, code: 'not_found', error: e?.message || 'Cannot stat search directory.' };
    }
    if (!st.isDirectory()) {
      return { ok: false, code: 'invalid_argument', error: 'Search path must be a directory.' };
    }
    startRoots.push({ dir: resolved.canonicalPath, canonicalRoot: resolved.matchedRoot });
  } else {
    for (const r of resolveCanonicalRoots(allow.folders)) {
      startRoots.push({ dir: r.root, canonicalRoot: r.root });
    }
    if (startRoots.length === 0) {
      return { ok: false, code: 'not_found', error: describeUnusableFolders(allow.folders) };
    }
    searchWarning = unusableFoldersWarning(inspectAllowedFolders(allow.folders).map((f) => f.report));
  }

  const matches: Array<{ path: string; kind: 'filename' | 'content'; line?: number; snippet?: string }> = [];
  const visitedDirs = new Set<string>();
  const readFailures: Array<{ dir: string; code: string }> = [];
  let filesScanned = 0;
  let truncated = false;

  const queue: Array<{ dir: string; canonicalRoot: string; depth: number }> = startRoots.map((r) => ({ ...r, depth: 0 }));

  while (queue.length > 0 && !truncated) {
    const cur = queue.shift()!;
    let curStat: fs.Stats;
    try { curStat = fs.statSync(cur.dir); } catch (err: any) {
      readFailures.push({ dir: cur.dir, code: String(err?.code || 'error') });
      continue;
    }
    const dirKey = `${curStat.dev}:${curStat.ino}`;
    if (visitedDirs.has(dirKey)) continue;

    let dirents: fs.Dirent[];
    try { dirents = fs.readdirSync(cur.dir, { withFileTypes: true }); } catch (err: any) {
      // A directory counts as searched only once its listing was actually read.
      readFailures.push({ dir: cur.dir, code: String(err?.code || 'error') });
      continue;
    }
    visitedDirs.add(dirKey);
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const d of dirents) {
      if (isSensitiveSegmentName(d.name)) continue;
      const childPath = path.join(cur.dir, d.name);
      const safe = isSafeDescendantEntry(childPath, cur.canonicalRoot);
      if (!safe) continue;

      if (safe.stat.isDirectory()) {
        if (SKIP_SEARCH_DIRS.has(d.name.toLowerCase())) continue;
        if (cur.depth < MAX_SEARCH_DEPTH) {
          queue.push({ dir: safe.realPath, canonicalRoot: cur.canonicalRoot, depth: cur.depth + 1 });
        }
        continue;
      }
      if (!safe.stat.isFile()) continue;

      filesScanned += 1;
      if (filesScanned > MAX_SEARCH_FILES_SCANNED) {
        truncated = true;
        break;
      }

      if (d.name.toLowerCase().includes(needle)) {
        matches.push({ path: childPath, kind: 'filename' });
        if (matches.length >= maxMatches) {
          truncated = true;
          break;
        }
      }

      if (filenameOnly || safe.stat.size > MAX_SEARCH_FILE_BYTES || safe.stat.size === 0) continue;

      let buf: Buffer;
      try { buf = fs.readFileSync(safe.realPath); } catch { continue; }
      if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) continue; // skip binary

      const text = buf.toString('utf8');
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          matches.push({
            path: childPath,
            kind: 'content',
            line: i + 1,
            snippet: lines[i].trim().slice(0, 240),
          });
          if (matches.length >= maxMatches) {
            truncated = true;
            break;
          }
          break; // at most one content hit per file to cover more files within the match cap
        }
      }
    }
  }

  // A directory that could not be listed is reported, never silently dropped: a search that
  // targets an unreadable folder must not answer a confident zero.
  if (readFailures.length > 0) {
    const failureText = `searched folders could not be read on this device: ${readFailures.map((f) => `${escapePathForText(f.dir)} (${f.code})`).join('; ')}`;
    if (visitedDirs.size === 0) {
      return { ok: false, code: 'not_found', error: searchWarning ? `${searchWarning} ${failureText}` : `None of the ${failureText}` };
    }
    searchWarning = [searchWarning, `Some ${failureText}`].filter(Boolean).join(' ');
  }

  return {
    ok: true,
    query,
    ...(searchWarning ? { warning: searchWarning } : {}),
    matches,
    matchCount: matches.length,
    filesScanned,
    truncated,
  };
}

export function localWriteFile(params: Record<string, unknown>, opts?: LocalFileExecOptions): Record<string, unknown> {
  const allow = parseAllowlistFromParams(params, opts);
  if (!allow.ok) return { ...allow };

  if (typeof params.content !== 'string') {
    return { ok: false, code: 'invalid_argument', error: 'content must be a string.' };
  }
  const byteLength = Buffer.byteLength(params.content, 'utf8');
  if (byteLength > MAX_WRITE_BYTES) {
    return {
      ok: false,
      code: 'too_large',
      error: `Content size (${byteLength} bytes) exceeds maximum allowed write size (${MAX_WRITE_BYTES} bytes).`,
    };
  }

  const resolved = resolveSafeLocalPath(params.path, allow.folders, 'write');
  if (!resolved.ok) return { ...resolved };

  if (resolved.exists) {
    if (params.overwrite === false) {
      return { ok: false, code: 'invalid_argument', error: 'Target file already exists and overwrite is false.' };
    }
    try {
      const lstat = fs.lstatSync(resolved.canonicalPath);
      if (lstat.isSymbolicLink()) {
        return { ok: false, code: 'symlink_escape', error: 'Refusing to write through a symbolic link.' };
      }
      if (lstat.isDirectory()) {
        return { ok: false, code: 'invalid_argument', error: 'Target path is a directory, not a file.' };
      }
    } catch (e: any) {
      return { ok: false, code: 'io_error', error: e?.message || 'Cannot inspect target file.' };
    }
  }

  const parentDir = path.dirname(resolved.canonicalPath);
  try {
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    // Re-verify canonical parent directory immediately before writing (TOCTOU defense).
    const realParent = fs.realpathSync(parentDir);
    if (!isRealPathInsideRoot(realParent, resolved.matchedRoot)) {
      return { ok: false, code: 'symlink_escape', error: 'Parent directory escapes outside your allowed local folders.' };
    }
    const finalPath = path.join(realParent, path.basename(resolved.canonicalPath));
    // Re-check leaf isn't a symlink if it already exists.
    try {
      const leafStat = fs.lstatSync(finalPath);
      if (leafStat.isSymbolicLink()) {
        return { ok: false, code: 'symlink_escape', error: 'Refusing to write through a symbolic link.' };
      }
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err;
    }
    fs.writeFileSync(finalPath, params.content, { encoding: 'utf8' });
    return {
      ok: true,
      path: finalPath,
      bytesWritten: byteLength,
      created: !resolved.exists,
      overwritten: resolved.exists,
    };
  } catch (e: any) {
    return { ok: false, code: 'io_error', error: `Failed to write file: ${e?.message || String(e)}` };
  }
}

export const LOCAL_FILE_METHODS = new Set([
  'local_list_files',
  'local_read_file',
  'local_search_files',
  'local_write_file',
]);

export function executeLocalFileCommand(
  method: string,
  params: Record<string, unknown>,
  opts?: LocalFileExecOptions,
): Record<string, unknown> {
  switch (method) {
    case 'local_list_files':
      return localListFiles(params, opts);
    case 'local_read_file':
      return localReadFile(params, opts);
    case 'local_search_files':
      return localSearchFiles(params, opts);
    case 'local_write_file':
      return localWriteFile(params, opts);
    default:
      return { ok: false, code: 'invalid_argument', error: `Unknown local file method: ${method}` };
  }
}
