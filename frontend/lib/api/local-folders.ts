/**
 * G19 Cowork Mode — Allowed Local Folders API client & fail-closed client validator.
 *
 * Kept in its own module (leaving lib/api/digby.ts untouched).
 *
 *   GET    /digby/computer-agent/local-folders     → { folders, limits }
 *   POST   /digby/computer-agent/local-folders     → { folder }
 *   DELETE /digby/computer-agent/local-folders/:id → { deleted: true, id }
 */

import apiClient from '../api-client';

export type LocalFolderAccessMode = 'read_only' | 'read_write';

export interface AllowedLocalFolder {
  id: string;
  path: string;
  label?: string;
  mode: LocalFolderAccessMode;
  deviceId?: string | null;
  createdAt: string;
}

export interface LocalFoldersLimits {
  maxAllowedFolders: number;
  maxReadBytes: number;
  maxWriteBytes: number;
  maxListEntries: number;
  maxSearchMatches: number;
}

export interface AddLocalFolderInput {
  path: string;
  label?: string;
  mode: LocalFolderAccessMode;
  deviceId?: string | null;
}

export const DEFAULT_LOCAL_FOLDERS_LIMITS: LocalFoldersLimits = {
  maxAllowedFolders: 10,
  maxReadBytes: 256 * 1024,
  maxWriteBytes: 512 * 1024,
  maxListEntries: 200,
  maxSearchMatches: 50,
};

export type LocalFolderClientValidationCode =
  | 'empty'
  | 'relative'
  | 'traversal'
  | 'forbidden_root'
  | 'sensitive_path';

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

function hasSegmentSeq(haystack: readonly string[], needle: readonly string[]): boolean {
  if (haystack.length < needle.length) return false;
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

/**
 * Mirror of backend `validateAllowedFolderPath` for instant UI feedback before
 * submitting (the server re-validates fail-closed on every request).
 */
export function validateLocalFolderPathClient(
  rawPath: string,
): { ok: true } | { ok: false; code: LocalFolderClientValidationCode } {
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: false, code: 'empty' };
  if (CONTROL_CHARS_RE.test(trimmed)) return { ok: false, code: 'traversal' };
  if (WIN_UNC_RE.test(trimmed) || WIN_DRIVE_ONLY_RE.test(trimmed)) {
    return { ok: false, code: 'forbidden_root' };
  }
  if (trimmed.startsWith('~')) return { ok: false, code: 'relative' };

  const isWin = WIN_DRIVE_ABS_RE.test(trimmed);
  const isPosix = !isWin && trimmed.startsWith('/');
  if (!isWin && !isPosix) return { ok: false, code: 'relative' };
  if (isPosix && trimmed.includes('\\')) return { ok: false, code: 'traversal' };

  const rawParts = (isWin ? trimmed.slice(2).replace(/\\/g, '/') : trimmed)
    .split('/')
    .filter((s) => s.length > 0);

  for (const seg of rawParts) {
    if (seg === '..' || seg === '.') return { ok: false, code: 'traversal' };
    if (isWin && seg.includes(':')) return { ok: false, code: 'traversal' };
  }

  if (rawParts.length === 0) return { ok: false, code: 'forbidden_root' };
  const lower = rawParts.map((s) => s.toLowerCase());
  const first = lower[0];

  if (isPosix) {
    if (FORBIDDEN_POSIX_TOP_DIRS.has(first)) return { ok: false, code: 'forbidden_root' };
    if ((first === 'users' || first === 'home') && rawParts.length <= 2) {
      return { ok: false, code: 'forbidden_root' };
    }
  } else {
    if (FORBIDDEN_WINDOWS_TOP_DIRS.has(first)) return { ok: false, code: 'forbidden_root' };
    if (first === 'users' && rawParts.length <= 2) {
      return { ok: false, code: 'forbidden_root' };
    }
  }

  for (const seg of rawParts) {
    if (SENSITIVE_EXACT_SEGMENTS.has(seg.toLowerCase()) || SENSITIVE_DOTENV_RE.test(seg) || SENSITIVE_KEY_EXT_RE.test(seg)) {
      return { ok: false, code: 'sensitive_path' };
    }
  }
  for (const seq of SENSITIVE_SUBPATH_SEQUENCES) {
    if (hasSegmentSeq(lower, seq)) return { ok: false, code: 'sensitive_path' };
  }

  return { ok: true };
}

export const localFoldersApi = {
  list: async (opts?: { signal?: AbortSignal }): Promise<{ folders: AllowedLocalFolder[]; limits: LocalFoldersLimits }> => {
    const res = await apiClient.get('/digby/computer-agent/local-folders', { signal: opts?.signal });
    const data = res.data?.data ?? {};
    return {
      folders: Array.isArray(data.folders) ? data.folders : [],
      limits: data.limits ?? DEFAULT_LOCAL_FOLDERS_LIMITS,
    };
  },

  add: async (body: AddLocalFolderInput): Promise<AllowedLocalFolder> => {
    const res = await apiClient.post('/digby/computer-agent/local-folders', body);
    return res.data.data.folder;
  },

  remove: async (folderId: string): Promise<{ deleted: true; id: string }> => {
    const res = await apiClient.delete(`/digby/computer-agent/local-folders/${encodeURIComponent(folderId)}`);
    return res.data.data;
  },
};
