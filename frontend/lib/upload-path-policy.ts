/**
 * Shared client-side upload path & secret-file policy (Phase 1 consolidation).
 *
 * Mirrors `backend/src/modules/crossmodel/upload-path-policy.ts` so browser folder
 * selection and drag-and-drop prune `.git`, `.digby`, `.env*`, keys, cloud
 * credentials, and `node_modules`/build directories BEFORE bytes ever leave
 * the user's device. The backend re-enforces the exact same rules authoritatively.
 */

export const MAX_UPLOAD_PATH_BYTES = 1024;
export const MAX_UPLOAD_SEGMENT_BYTES = 255;
export const MAX_UPLOAD_PATH_DEPTH = 32;

const BIDI_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const HFS_IGNORABLE_RE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const GIT_SHORT_ALIAS_RE = /^git~\d+$/i;

const HARD_DENY_SEGMENTS = new Set(['.git', '.digby']);
const SECRET_DIR_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.terraform']);
const SECRET_EXACT_NAMES = new Set([
  '.env', '.envrc', '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.gitconfig',
  '.pgpass', '.htpasswd', '.vault-token', 'kubeconfig',
  'id_rsa', 'id_ed25519', 'id_ed448', 'id_ecdsa', 'id_dsa', 'id_rsa.pub', 'id_ed25519.pub', 'id_ed448.pub',
  'credentials', 'credentials.json', 'token.json', 'auth.json', 'service-account.json',
]);
const SECRET_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfstate|tfvars)$/i;
const SECRET_TFSTATE_BACKUP_RE = /\.tfstate\..+$/i;

const DEFAULT_IGNORE_DIRS = new Set([
  'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache',
  '.ruff_cache', '.next', '.nuxt', '.turbo', '.cache', 'dist', 'build', 'target',
  '__macosx', '.idea', '.vscode',
]);

const DEFAULT_IGNORE_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

const utf8Len = (s: string) => new TextEncoder().encode(s).byteLength;

export type NormalizePathResult =
  | { ok: true; relPath: string; segments: string[]; collisionKey: string }
  | { ok: false; reason: string };

export function normalizeUploadRelPath(raw: string): NormalizePathResult {
  if (typeof raw !== 'string' || raw.length === 0) return { ok: false, reason: 'empty path' };
  if (CONTROL_RE.test(raw)) return { ok: false, reason: 'path contains control characters or NUL' };
  if (BIDI_RE.test(raw)) return { ok: false, reason: 'path contains unsafe bidirectional characters' };
  const nfc = raw.normalize('NFC');
  if (nfc.includes('\\')) return { ok: false, reason: 'backslashes are not allowed in archive paths' };
  if (nfc.startsWith('/')) return { ok: false, reason: 'absolute paths are not allowed' };
  if (/^[A-Za-z]:/.test(nfc) || nfc.includes(':')) return { ok: false, reason: 'drive-qualified or colon paths are not allowed' };
  if (utf8Len(nfc) > MAX_UPLOAD_PATH_BYTES) return { ok: false, reason: `path exceeds ${MAX_UPLOAD_PATH_BYTES} bytes` };

  const trimmed = nfc.endsWith('/') ? nfc.slice(0, -1) : nfc;
  if (!trimmed) return { ok: false, reason: 'empty path' };

  const segments = trimmed.split('/');
  if (segments.length > MAX_UPLOAD_PATH_DEPTH) return { ok: false, reason: `path exceeds max depth of ${MAX_UPLOAD_PATH_DEPTH}` };

  for (const seg of segments) {
    if (!seg) return { ok: false, reason: 'empty path segment' };
    if (seg === '.' || seg === '..') return { ok: false, reason: 'path traversal segment not allowed' };
    if (utf8Len(seg) > MAX_UPLOAD_SEGMENT_BYTES) return { ok: false, reason: `path segment exceeds ${MAX_UPLOAD_SEGMENT_BYTES} bytes` };
    if (seg.endsWith('.') || seg.endsWith(' ')) return { ok: false, reason: 'trailing dot or space in path segment is not allowed' };
    if (WINDOWS_RESERVED_RE.test(seg)) return { ok: false, reason: `reserved filename "${seg}" is not allowed` };
  }

  return {
    ok: true,
    relPath: segments.join('/'),
    segments,
    collisionKey: segments.map((s) => s.toUpperCase().toLowerCase()).join('/'),
  };
}

export type PathPolicyVerdict =
  | { action: 'allow' }
  | { action: 'skip'; category: 'security' | 'secret' | 'ignored'; reason: string };

function canonicalSegment(seg: string): string {
  return seg.replace(HFS_IGNORABLE_RE, '').trim().toLowerCase();
}

export function classifyUploadPath(segments: readonly string[], isDirectory = false): PathPolicyVerdict {
  const canonical = segments.map(canonicalSegment);

  for (const c of canonical) {
    if (HARD_DENY_SEGMENTS.has(c) || GIT_SHORT_ALIAS_RE.test(c)) {
      return { action: 'skip', category: 'security', reason: `blocked internal directory (${c})` };
    }
  }

  for (let i = 0; i < canonical.length; i++) {
    const c = canonical[i];
    if (SECRET_DIR_SEGMENTS.has(c)) {
      return { action: 'skip', category: 'secret', reason: `excluded sensitive directory (${c})` };
    }
    if (c === '.docker' && i + 1 < canonical.length && canonical[i + 1] === 'config.json') {
      return { action: 'skip', category: 'secret', reason: 'excluded Docker credential file (.docker/config.json)' };
    }
    if (c === '.cargo' && i + 1 < canonical.length && (canonical[i + 1] === 'credentials' || canonical[i + 1] === 'credentials.toml')) {
      return { action: 'skip', category: 'secret', reason: 'excluded Cargo credential file' };
    }
  }

  const dirLimit = isDirectory ? canonical.length : canonical.length - 1;
  for (let i = 0; i < dirLimit; i++) {
    if (DEFAULT_IGNORE_DIRS.has(canonical[i])) {
      return { action: 'skip', category: 'ignored', reason: `excluded build/dependency folder (${segments[i]})` };
    }
  }

  if (isDirectory) return { action: 'allow' };

  const leaf = canonical[canonical.length - 1] ?? '';
  if (
    SECRET_EXACT_NAMES.has(leaf) ||
    leaf.startsWith('.env.') ||
    SECRET_EXT_RE.test(leaf) ||
    SECRET_TFSTATE_BACKUP_RE.test(leaf)
  ) {
    return { action: 'skip', category: 'secret', reason: `excluded sensitive file (${segments[segments.length - 1]})` };
  }

  if (DEFAULT_IGNORE_FILES.has(leaf) || leaf.startsWith('._')) {
    return { action: 'skip', category: 'ignored', reason: `excluded system metadata file (${segments[segments.length - 1]})` };
  }

  return { action: 'allow' };
}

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
