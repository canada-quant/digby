/**
 * Shared upload path & secret-file policy (Phase 1 consolidation).
 *
 * Pure leaf module (zero runtime imports) — safe to import anywhere in backend,
 * worker, and keyless Jest unit tests. Mirrored identically on the frontend
 * (`frontend/lib/upload-path-policy.ts`) so client-side directory traversal
 * filters secret and build-noise files BEFORE bytes leave the browser, while
 * the backend re-enforces the exact same rules authoritatively on every upload.
 */

export const MAX_UPLOAD_PATH_BYTES = 1024;
export const MAX_UPLOAD_SEGMENT_BYTES = 255;
export const MAX_UPLOAD_PATH_DEPTH = 32;

// Unsafe Unicode bidirectional formatting / override characters (Trojan Source / UI spoofing).
const BIDI_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
// ASCII C0/DEL + C1 control chars (incl. 8-bit CSI U+009B) + Unicode line/paragraph separators.
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
// HFS+ ignorable code points that macOS filesystems strip when comparing names
// (e.g., `.g\u200cit` aliasing `.git` on HFS+).
const HFS_IGNORABLE_RE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
// Windows reserved device names (with or without extension).
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
// Windows 8.3 short alias for `.git` (e.g. `git~1`).
const GIT_SHORT_ALIAS_RE = /^git~\d+$/i;

const HARD_DENY_SEGMENTS = new Set(['.git', '.digby']);

const SECRET_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.terraform',
]);

const SECRET_EXACT_NAMES = new Set([
  '.env',
  '.envrc',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.gitconfig',
  '.pgpass',
  '.htpasswd',
  '.vault-token',
  'kubeconfig',
  'id_rsa',
  'id_ed25519',
  'id_ed448',
  'id_ecdsa',
  'id_dsa',
  'id_rsa.pub',
  'id_ed25519.pub',
  'id_ed448.pub',
  'credentials',
  'credentials.json',
  'token.json',
  'auth.json',
  'service-account.json',
]);

const SECRET_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfstate|tfvars)$/i;
const SECRET_TFSTATE_BACKUP_RE = /\.tfstate\..+$/i;

const DEFAULT_IGNORE_DIRS = new Set([
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'target',
  '__macosx',
  '.idea',
  '.vscode',
]);

const DEFAULT_IGNORE_FILES = new Set([
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
]);

export type NormalizePathResult =
  | { ok: true; relPath: string; segments: string[]; collisionKey: string }
  | { ok: false; reason: string };

/**
 * Validate and normalize one relative file path inside an uploaded folder or archive.
 * Rejects absolute paths, drive letters, UNC paths, backslashes, alternate data
 * streams (`:`), `.` / `..` traversal, control/bidi characters, trailing dots
 * or spaces (OS alias vectors), Windows reserved device names, and oversize paths.
 */
export function normalizeUploadRelPath(raw: string): NormalizePathResult {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, reason: 'empty path' };
  }
  if (CONTROL_RE.test(raw)) {
    return { ok: false, reason: 'path contains control characters or NUL' };
  }
  if (BIDI_RE.test(raw)) {
    return { ok: false, reason: 'path contains unsafe bidirectional characters' };
  }
  const nfc = raw.normalize('NFC');
  if (nfc.includes('\\')) {
    return { ok: false, reason: 'backslashes are not allowed in archive paths' };
  }
  if (nfc.startsWith('/')) {
    return { ok: false, reason: 'absolute paths are not allowed' };
  }
  if (/^[A-Za-z]:/.test(nfc) || nfc.includes(':')) {
    return { ok: false, reason: 'drive-qualified or colon paths are not allowed' };
  }
  if (Buffer.byteLength(nfc, 'utf8') > MAX_UPLOAD_PATH_BYTES) {
    return { ok: false, reason: `path exceeds ${MAX_UPLOAD_PATH_BYTES} bytes` };
  }

  const trimmed = nfc.endsWith('/') ? nfc.slice(0, -1) : nfc;
  if (!trimmed) {
    return { ok: false, reason: 'empty path' };
  }

  const segments = trimmed.split('/');
  if (segments.length > MAX_UPLOAD_PATH_DEPTH) {
    return { ok: false, reason: `path exceeds max depth of ${MAX_UPLOAD_PATH_DEPTH}` };
  }

  for (const seg of segments) {
    if (!seg) return { ok: false, reason: 'empty path segment' };
    if (seg === '.' || seg === '..') return { ok: false, reason: 'path traversal segment not allowed' };
    if (Buffer.byteLength(seg, 'utf8') > MAX_UPLOAD_SEGMENT_BYTES) {
      return { ok: false, reason: `path segment exceeds ${MAX_UPLOAD_SEGMENT_BYTES} bytes` };
    }
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      return { ok: false, reason: 'trailing dot or space in path segment is not allowed' };
    }
    if (WINDOWS_RESERVED_RE.test(seg)) {
      return { ok: false, reason: `reserved filename "${seg}" is not allowed` };
    }
  }

  const relPath = segments.join('/');
  // Full Unicode case-fold approximation (folds ſ/s, ς/σ on case-insensitive filesystems).
  const collisionKey = segments.map((s) => s.toUpperCase().toLowerCase()).join('/');
  return { ok: true, relPath, segments, collisionKey };
}

export type PathPolicyVerdict =
  | { action: 'allow' }
  | { action: 'skip'; category: 'security' | 'secret' | 'ignored'; reason: string };

/** Normalize one segment for HFS+/Windows alias-resistant comparison. */
function canonicalSegment(seg: string): string {
  return seg.replace(HFS_IGNORABLE_RE, '').trim().toLowerCase();
}

/**
 * Classify a validated relative path (or directory segments during traversal).
 * Security-denied paths (`.git`, `.digby`) and secret files (`.env*`, keys,
 * cloud credentials) are enforced at EVERY depth — including inside a top-level
 * folder wrapper like `my-project/.git/...` or `my-project/.env`.
 */
export function classifyUploadPath(segments: readonly string[], isDirectory = false): PathPolicyVerdict {
  const canonical = segments.map(canonicalSegment);

  // 1. Hard security deny — never overridable (prevents git hook / fsmonitor RCE & harness dir spoofing).
  for (const c of canonical) {
    if (HARD_DENY_SEGMENTS.has(c) || GIT_SHORT_ALIAS_RE.test(c)) {
      return { action: 'skip', category: 'security', reason: `blocked internal directory (${c})` };
    }
  }

  // 2. Secret directories at any depth.
  for (let i = 0; i < canonical.length; i++) {
    const c = canonical[i];
    if (SECRET_DIR_SEGMENTS.has(c)) {
      return { action: 'skip', category: 'secret', reason: `excluded sensitive directory (${c})` };
    }
    // `.docker/config.json` specifically (preserve harmless `.dockerignore` / `.docker/` Dockerfiles).
    if (c === '.docker' && i + 1 < canonical.length && canonical[i + 1] === 'config.json') {
      return { action: 'skip', category: 'secret', reason: 'excluded Docker credential file (.docker/config.json)' };
    }
    // `.cargo/credentials` / `.cargo/credentials.toml` (preserve `.cargo/config.toml`).
    if (c === '.cargo' && i + 1 < canonical.length && (canonical[i + 1] === 'credentials' || canonical[i + 1] === 'credentials.toml')) {
      return { action: 'skip', category: 'secret', reason: 'excluded Cargo credential file' };
    }
  }

  // 3. Default ignored build/vendor directories (checked at every non-leaf segment, or leaf if isDirectory).
  const dirLimit = isDirectory ? canonical.length : canonical.length - 1;
  for (let i = 0; i < dirLimit; i++) {
    if (DEFAULT_IGNORE_DIRS.has(canonical[i])) {
      return { action: 'skip', category: 'ignored', reason: `excluded build/dependency folder (${segments[i]})` };
    }
  }

  if (isDirectory) return { action: 'allow' };

  // 4. File-level secret checks on the leaf filename.
  const leaf = canonical[canonical.length - 1] ?? '';
  if (
    SECRET_EXACT_NAMES.has(leaf) ||
    leaf.startsWith('.env.') ||
    SECRET_EXT_RE.test(leaf) ||
    SECRET_TFSTATE_BACKUP_RE.test(leaf)
  ) {
    return { action: 'skip', category: 'secret', reason: `excluded sensitive file (${segments[segments.length - 1]})` };
  }

  // 5. OS metadata / Finder junk files.
  if (DEFAULT_IGNORE_FILES.has(leaf) || leaf.startsWith('._')) {
    return { action: 'skip', category: 'ignored', reason: `excluded system metadata file (${segments[segments.length - 1]})` };
  }

  return { action: 'allow' };
}

/** Sanitize a user-supplied folder/archive display name into a safe single-segment root label. */
export function sanitizeArchiveRootName(raw: string): string {
  const stripped = String(raw || '')
    .replace(/\.zip$/i, '')
    .replace(/[\\/]+/g, '-')
    .replace(CONTROL_RE, '')
    .replace(BIDI_RE, '')
    .replace(/[^\w.\-() ]+/g, '_')
    .replace(/^[.\s_-]+|[.\s_-]+$/g, '')
    .slice(0, 80);
  if (!stripped || WINDOWS_RESERVED_RE.test(stripped)) return 'folder';
  return stripped;
}
