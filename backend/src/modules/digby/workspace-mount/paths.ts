/**
 * Pure lexical path normalization & confinement helper for WorkspaceMount
 * (zero runtime/DB/Redis imports).
 *
 * Accepts relative POSIX paths (empty string or '.' = mount root) and rejects:
 *   - non-string values, NUL bytes, control chars / Unicode line separators
 *   - backslashes (Windows separator ambiguity)
 *   - absolute paths and Windows drive-letter prefixes
 *   - any '..' traversal segment (raw or post-normalization)
 *   - optionally banned segments ('.git', 'node_modules') case-insensitively
 */

import * as path from 'path';
import { WorkspaceMountError } from './contracts';

const CONTROL_OR_LINE_SEP_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

export interface NormalizeMountPathOptions {
  /** Reject empty/root path (true for file reads, false for directory listings). */
  requireNonEmpty?: boolean;
  /** Reject .git / node_modules segments (default true). */
  banGitAndNodeModules?: boolean;
}

export function normalizeMountRelPath(rawInput: unknown, opts: NormalizeMountPathOptions = {}): string {
  const { requireNonEmpty = false, banGitAndNodeModules = true } = opts;
  if (rawInput === undefined || rawInput === null || rawInput === '') {
    if (requireNonEmpty) {
      throw new WorkspaceMountError('invalid_path', 400, 'path is required');
    }
    return '';
  }
  if (typeof rawInput !== 'string') {
    throw new WorkspaceMountError('invalid_path', 400, 'path must be a string');
  }
  if (CONTROL_OR_LINE_SEP_RE.test(rawInput)) {
    throw new WorkspaceMountError('invalid_path', 400, 'Invalid path characters');
  }
  if (rawInput.includes('\\')) {
    throw new WorkspaceMountError('invalid_path', 400, 'Backslashes are not allowed in mount paths');
  }
  if (path.posix.isAbsolute(rawInput) || /^[a-zA-Z]:/.test(rawInput)) {
    throw new WorkspaceMountError('invalid_path', 400, 'Absolute paths are not allowed');
  }
  const rawSegments = rawInput.split('/');
  if (rawSegments.some((s) => s === '..')) {
    throw new WorkspaceMountError('invalid_path', 400, 'Path traversal is not allowed');
  }
  const normalized = path.posix.normalize(rawInput);
  const segments = normalized.split('/').filter((s) => s && s !== '.');
  if (segments.some((s) => s === '..')) {
    throw new WorkspaceMountError('invalid_path', 400, 'Path traversal is not allowed');
  }
  if (banGitAndNodeModules) {
    for (const seg of segments) {
      const folded = seg.toUpperCase().toLowerCase();
      if (folded === '.git' || folded === 'node_modules') {
        throw new WorkspaceMountError('denied', 400, `Access to ${folded} is not allowed`);
      }
    }
  }
  const joined = segments.join('/');
  if (requireNonEmpty && !joined) {
    throw new WorkspaceMountError('invalid_path', 400, 'path is required');
  }
  return joined;
}

/**
 * Project ONE directory level (immediate children, dirs sorted before files)
 * from a flat list of clean archive entries. Pure helper used by the bundle
 * mount adapter so flat ZIP manifests present the exact same lazy directory
 * contract as server worktrees.
 */
export function projectFlatEntriesToLevel<T extends { path: string; size: number; isText?: boolean }>(
  flatEntries: readonly T[],
  relDir: string,
): Array<{ name: string; path: string; type: 'file' | 'dir'; size?: number; isText?: boolean }> {
  const prefix = relDir ? `${relDir}/` : '';
  const dirs = new Map<string, { name: string; path: string; type: 'dir' }>();
  const files = new Map<string, { name: string; path: string; type: 'file'; size: number; isText?: boolean }>();

  for (const entry of flatEntries) {
    if (prefix && !entry.path.startsWith(prefix)) continue;
    const rest = prefix ? entry.path.slice(prefix.length) : entry.path;
    if (!rest) continue;
    const slash = rest.indexOf('/');
    if (slash >= 0) {
      const dirName = rest.slice(0, slash);
      if (dirName && !dirs.has(dirName)) {
        dirs.set(dirName, { name: dirName, path: prefix ? `${prefix}${dirName}` : dirName, type: 'dir' });
      }
    } else if (!files.has(rest)) {
      files.set(rest, {
        name: rest,
        path: entry.path,
        type: 'file',
        size: entry.size,
        ...(entry.isText !== undefined ? { isText: entry.isText } : {}),
      });
    }
  }

  const cmp = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return [...[...dirs.values()].sort(cmp), ...[...files.values()].sort(cmp)];
}
